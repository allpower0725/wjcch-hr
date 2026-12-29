"""Exercise 調班 (shift swaps) and 代班人 (substitutes): the confirming step on the shared approval cases, the new
effective roster versions they produce, and how they show in rosters and 主管簽核, with synthetic units in
wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from operator import itemgetter
import os
from pathlib import Path
import sys
from threading import Barrier
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from test_employee_maintenance import WEB_ROLES, isolated_db, make_admin, sign_in, token_hash
from test_leave_requests import approve_all, ask, leave, leave_row
from test_my_attendance import TAIPEI, Ward, at, attendance, by_date, when
from test_punch_corrections import Org, decide, events, review, stamp, state, steps, view
from test_punch_roster_check import check

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection  # noqa: E402


def open_confirmed(conn, person, *confirmers, case_type="leave"):
    """A case on the applicant's route whose first steps are the colleagues' confirmations, in the order given."""
    return conn.execute("SELECT hr.approval_case_open(%s, %s, NULL, NULL, %s::integer[])",
                        (person, case_type, list(confirmers))).fetchone()[0]


def inbox(conn, actor, kind="leave"):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "approvalInbox", "type": kind}))


def access(conn, actor):
    return check(conn, "hr.roster_review_access(%s)", actor)


def case_events(conn, case):
    return conn.execute("""
        SELECT position, actor_id, action, reason FROM hr.approval_case_event WHERE case_id = %s ORDER BY event_id
    """, (case,)).fetchall()


def test_confirm_step_comes_first(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    assert steps(conn, case) == [
        (1, org.other, "confirm", "waiting"), (2, org.head, "approve", "waiting"),
        (3, org.chief, "approve", "waiting"), (4, org.executive, "decide", "waiting"),
    ]
    assert conn.execute("SELECT department_ids FROM hr.approval_case_step WHERE case_id = %s AND position = 1",
                        (case,)).fetchone()[0] == [org.unit]
    assert events(conn, case) == ["submit"]
    seen = view(conn, org.other, case)
    assert (seen["canConfirm"], seen["canDecline"], seen["canReview"], seen["canReturn"], seen["canReject"]) == (
        True, True, False, False, False)
    assert (seen["position"], seen["assignee"], seen["blockReason"]) == (1, org.name(org.other), None)
    assert [step["current"] for step in seen["steps"]] == [True, False, False, False]
    # The managers wait until the colleague agrees: they neither see the case nor find it among their work.
    assert view(conn, org.head, case) is None
    assert inbox(conn, org.head)["waiting"] == []
    applicant = view(conn, org.staff, case)
    assert (applicant["canConfirm"], applicant["canDecline"], applicant["canWithdraw"]) == (False, False, True)
    # Without a confirmer the route is as before.
    plain = conn.execute("SELECT hr.approval_case_open(%s, 'leave', NULL, NULL)", (org.staff,)).fetchone()[0]
    assert steps(conn, plain)[0] == (1, org.head, "approve", "waiting")
    assert view(conn, org.staff, plain)["canConfirm"] is False


def test_managers_wait_for_confirmation(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    waiting = {"status": 409, "error": "對象同仁尚未確認。"}
    assert review(conn, org.head, case, "approve", 2) == waiting
    assert review(conn, org.head, case, "return", 2, "時間不對") == waiting
    assert review(conn, org.head, case, "reject", 2, "不符規定") == waiting
    assert review(conn, org.other, case, "confirm", 1) == {"caseId": str(case), "effective": False}
    assert state(conn, case) == ("submitted", False)
    assert steps(conn, case)[0] == (1, org.other, "confirm", "confirmed")
    assert case_events(conn, case) == [(None, org.staff, "submit", None), (1, org.other, "confirm", None)]
    assert len(inbox(conn, org.head)["waiting"]) == 1
    assert view(conn, org.head, case)["canReview"] is True
    # The colleague still sees what they agreed to, without anything left to do.
    after = view(conn, org.other, case)
    assert (after["canConfirm"], after["canDecline"], after["canReview"]) == (False, False, False)
    # Agreeing does not stop the applicant taking the case back; a manager's approval does.
    assert view(conn, org.staff, case)["canWithdraw"] is True
    assert review(conn, org.head, case, "approve", 2) == {"caseId": str(case), "effective": False}
    assert view(conn, org.staff, case)["canWithdraw"] is False
    assert review(conn, org.staff, case, "withdraw") == {"status": 409, "error": "案件已有簽核動作，無法取回。"}


def test_decline_sends_the_case_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    missing = {"status": 422, "error": "請填寫不同意的原因，最多 500 字。"}
    assert review(conn, org.other, case, "decline", 1) == missing
    assert review(conn, org.other, case, "decline", 1, "　 ") == missing
    assert review(conn, org.other, case, "decline", 1, "x" * 501) == missing
    assert review(conn, org.other, case, "decline", 1, "那天有事") == {"caseId": str(case), "effective": False}
    assert state(conn, case) == ("returned", True)
    assert steps(conn, case)[0] == (1, org.other, "confirm", "declined")
    assert case_events(conn, case)[-1] == (1, org.other, "decline", "那天有事")
    assert inbox(conn, org.head)["waiting"] == []
    assert view(conn, org.head, case) is None
    seen = view(conn, org.staff, case)
    assert (seen["status"], seen["canResubmit"], seen["canDrop"]) == ("returned", True, True)


def test_only_the_target_confirms(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    others = {"status": 403, "error": "只有對象同仁可以確認。"}
    assert review(conn, org.staff, case, "confirm", 1) == others
    assert review(conn, org.head, case, "decline", 1, "不行") == others
    assert review(conn, org.other, case, "confirm", 2) == {"status": 409, "error": "目前簽核關卡已變更。"}
    assert review(conn, org.other, case, "confirm", 1)["effective"] is False
    assert review(conn, org.other, case, "confirm", 1) == {"status": 409, "error": "案件已處理，請重新載入。"}
    assert review(conn, org.other, case, "decline", 1, "改變心意") == {"status": 409, "error": "案件已處理，請重新載入。"}
    # A case without a confirming step has nobody to confirm it.
    plain = conn.execute("SELECT hr.approval_case_open(%s, 'leave', NULL, NULL)", (org.staff,)).fetchone()[0]
    assert review(conn, org.other, plain, "confirm", 1) == others

    left = open_confirmed(conn, org.staff, org.other)
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = current_date WHERE employee_id = %s",
                 (org.other,))
    assert review(conn, org.other, left, "confirm", 1) == {"status": 409, "error": "對象同仁已不在職，請取回申請。"}
    assert view(conn, org.staff, left)["blockReason"] == "對象同仁已不在職，請取回申請。"
    assert review(conn, org.staff, left, "withdraw")["effective"] is False


def test_withdraw_before_confirmation(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    assert review(conn, org.staff, case, "withdraw") == {"caseId": str(case), "effective": False}
    assert state(conn, case) == ("withdrawn", True)
    assert steps(conn, case)[0] == (1, org.other, "confirm", "waiting")
    assert review(conn, org.other, case, "confirm", 1) == {"status": 409, "error": "案件已處理，請重新載入。"}


def test_review_access_ignores_confirm_steps(isolated_db):
    conn = isolated_db
    org = Org(conn)
    plain = org.ward.person()
    case = open_confirmed(conn, org.staff, plain)
    assert access(conn, plain) is False
    review(conn, plain, case, "confirm", 1)
    assert access(conn, plain) is False

    # Someone with no assignment who waits at the second step gets the entry only once the colleague agreed.
    later = org.ward.person()
    second = open_confirmed(conn, org.staff, plain)
    conn.execute("UPDATE hr.approval_case_step SET employee_id = %s WHERE case_id = %s AND position = 2", (later, second))
    assert access(conn, later) is False
    review(conn, plain, second, "confirm", 1)
    assert access(conn, later) is True


def test_confirm_constraints(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_confirmed(conn, org.staff, org.other)
    for statement in (
        # A confirming step is agreed or declined, never approved.
        "INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action, status) "
        "VALUES (%s, 9, %s, ARRAY[1], 'confirm', 'approved')",
        # Agreeing and declining belong to the confirming step.
        "UPDATE hr.approval_case_step SET status = 'confirmed' WHERE case_id = %s AND position = 2 AND %s IS NOT NULL",
        # A confirming step always has the colleague on it.
        "UPDATE hr.approval_case_step SET employee_id = NULL WHERE case_id = %s AND position = 1 AND %s IS NOT NULL",
    ):
        with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
            conn.execute(statement, (case, org.other))
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("INSERT INTO hr.approval_case_event(case_id, actor_id, action) VALUES (%s, %s, 'dance')",
                     (case, org.other))


def test_parallel_confirmations(isolated_db):
    conn = isolated_db
    org = Org(conn)
    plain = org.ward.person()
    # The same colleague twice gets one step; each colleague's step shows their own unit.
    case = open_confirmed(conn, org.staff, plain, org.other, plain)
    assert steps(conn, case) == [
        (1, plain, "confirm", "waiting"), (2, org.other, "confirm", "waiting"), (3, org.head, "approve", "waiting"),
        (4, org.chief, "approve", "waiting"), (5, org.executive, "decide", "waiting"),
    ]
    # Both answer at once: each on their own step, and whoever the case waits for names them both.
    for person, position in ((plain, 1), (org.other, 2)):
        seen = view(conn, person, case)
        assert (seen["canConfirm"], seen["position"]) == (True, position)
        assert seen["assignee"] == f"{org.name(plain)}、{org.name(org.other)}"
        assert [step["current"] for step in seen["steps"]] == [True, True, False, False, False]
    assert review(conn, org.other, case, "confirm", 1) == {"status": 409, "error": "目前簽核關卡已變更。"}
    assert review(conn, org.other, case, "confirm", 2)["effective"] is False
    # The managers wait for everyone, and the applicant can still take it back.
    assert review(conn, org.head, case, "approve", 3) == {"status": 409, "error": "對象同仁尚未確認。"}
    assert view(conn, org.head, case) is None and inbox(conn, org.head)["waiting"] == []
    seen = view(conn, org.staff, case)
    assert (seen["assignee"], seen["canWithdraw"]) == (org.name(plain), True)
    assert view(conn, org.other, case)["canConfirm"] is False
    assert review(conn, plain, case, "confirm", 1)["effective"] is False
    assert view(conn, org.head, case)["canReview"] is True
    assert review(conn, org.head, case, "approve", 3)["effective"] is False

    # One decline sends the case back, whoever agreed before.
    declined = open_confirmed(conn, org.staff, plain, org.other)
    review(conn, plain, declined, "confirm", 1)
    assert review(conn, org.other, declined, "decline", 2, "那天有事")["effective"] is False
    assert state(conn, declined) == ("returned", True)
    assert review(conn, plain, declined, "decline", 1, "改變心意") == {"status": 409, "error": "案件已處理，請重新載入。"}

    # Withdrawn after one colleague agreed, the case closes and nobody is left to answer.
    taken = open_confirmed(conn, org.staff, plain, org.other)
    review(conn, plain, taken, "confirm", 1)
    assert review(conn, org.staff, taken, "withdraw") == {"caseId": str(taken), "effective": False}
    assert review(conn, org.other, taken, "confirm", 2) == {"status": 409, "error": "案件已處理，請重新載入。"}

    # Nobody is asked who is not on record.
    with pytest.raises(psycopg.Error) as caught, conn.transaction():
        open_confirmed(conn, org.staff, plain, -1)
    assert (caught.value.sqlstate, caught.value.diag.message_primary) == ("P7101", "對象同仁尚未設定所屬單位。")


# --- Effective roster snapshots and the versions an approved case writes ---------------------------------------------

X = date(2027, 3, 10)


def snapshot(conn, person, day):
    return check(conn, "hr.roster_effective_day(%s, %s)", person, day)


def a_case(conn, person, unit, case_type="leave"):
    """A bare shared case the new versions can point back to."""
    return conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status)
        VALUES (%s, %s, %s, 'employee', 'submitted') RETURNING case_id
    """, (case_type, person, unit)).fetchone()[0]


def change(conn, person, day, after):
    return {"employeeId": person, "date": day.isoformat(), "before": snapshot(conn, person, day), "after": after}


def swap(conn, first, second, day):
    """Both people's days on one date, exchanged."""
    mine, theirs = snapshot(conn, first, day), snapshot(conn, second, day)
    return [change(conn, first, day, theirs), change(conn, second, day, mine)]


def apply(conn, case, actor, changes):
    conn.execute("SELECT hr.roster_case_apply(%s, %s, %s)", (case, actor, Jsonb(changes)))


def refused(conn, case, actor, changes):
    with pytest.raises(psycopg.Error) as caught, conn.transaction():
        apply(conn, case, actor, changes)
    assert caught.value.sqlstate == "P7104"
    return caught.value.diag.message_primary


def versions(conn, unit, month):
    return conn.execute("""
        SELECT version_id, version_no, status, source_case_id FROM hr.roster_version
        WHERE department_id = %s AND month_start = %s ORDER BY version_no
    """, (unit, month)).fetchall()


def content(conn, version):
    """Every day of a version with its own segments, keyed by person and date."""
    return {(row[0], row[1]): row[2:] for row in conn.execute("""
        SELECT d.employee_id, d.work_date, d.day_kind, d.shift_code, d.shift_type_id, d.shift_type_version_id, d.note,
          ARRAY(SELECT ARRAY[s.starts_at, s.ends_at] FROM hr.roster_shift_segment AS s
            WHERE s.roster_day_id = d.roster_day_id ORDER BY s.segment_no)
        FROM hr.roster_day AS d WHERE d.version_id = %s
    """, (version,))}


def spans(day):
    return [(when(s["start"]), when(s["end"])) for s in day["segments"]]


def test_effective_day_snapshot(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.preset(person, X, "A")
    split = snapshot(conn, person, X)
    assert split["employeeId"] == person and split["date"] == X.isoformat()
    assert (split["versionId"], split["departmentId"], split["monthStart"]) == (
        str(ward.version(X)), ward.unit, X.replace(day=1).isoformat())
    assert (split["kind"], split["code"], split["name"]) == ("work", "A", "A 班")
    assert split["shiftTypeId"] is not None and split["shiftTypeVersionId"] is not None
    assert spans(split) == [(at(X, 8), at(X, 12)), (at(X, 13), at(X, 17))]

    custom = X + timedelta(days=1)
    ward.shift(person, custom, (at(custom, 9), at(custom, 18)))
    own = snapshot(conn, person, custom)
    assert (own["kind"], own["code"], own["shiftTypeId"], own["shiftTypeVersionId"]) == ("work", None, None, None)
    assert spans(own) == [(at(custom, 9), at(custom, 18))]

    rest = X + timedelta(days=2)
    ward.preset(person, rest, "OFF")
    assert (snapshot(conn, person, rest)["kind"], snapshot(conn, person, rest)["segments"]) == ("off", [])
    assert "unscheduled" not in snapshot(conn, person, rest)

    # A day left blank in a month the person is on an effective roster is a day off of that roster.
    blank = X + timedelta(days=3)
    assert snapshot(conn, person, blank) == {
        "employeeId": person, "date": blank.isoformat(), "versionId": str(ward.version(X)), "departmentId": ward.unit,
        "monthStart": X.replace(day=1).isoformat(), "kind": "off", "code": None, "name": None, "shiftTypeId": None,
        "shiftTypeVersionId": None, "segments": [], "unscheduled": True}
    assert snapshot(conn, person, X.replace(month=X.month + 1)) is None
    assert snapshot(conn, ward.person(), X) is None

    # The same day in another unit's version: the version that took effect last wins, whatever its number.
    other = Ward(conn)
    other.day_shift(person, X)
    conn.execute("UPDATE hr.roster_version SET effective_at = now() - interval '1 day' WHERE version_id = %s",
                 (other.version(X),))
    assert snapshot(conn, person, X)["versionId"] == str(ward.version(X))
    conn.execute("UPDATE hr.roster_version SET effective_at = now() + interval '1 second' WHERE version_id = %s",
                 (other.version(X),))
    assert snapshot(conn, person, X)["versionId"] == str(other.version(X))


def test_apply_exchanges_within_one_unit(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    first, second, bystander = ward.person(), ward.person(), ward.person()
    ward.preset(first, X, "A")
    ward.shift(second, X, (at(X, 22), at(X, 30)))
    ward.day_shift(bystander, X)
    ward.day_shift(first, X + timedelta(days=1))
    conn.execute("UPDATE hr.roster_day SET note = '自己的備註' WHERE employee_id = %s AND work_date = %s", (first, X))
    old = ward.version(X)
    before = content(conn, old)
    case = a_case(conn, first, ward.unit)
    apply(conn, case, ward.author, swap(conn, first, second, X))

    (_, one, superseded, none), (new, two, effective, source) = versions(conn, ward.unit, X.replace(day=1))
    assert (one, superseded, none, two, effective, source) == (1, "superseded", None, 2, "effective", case)
    assert content(conn, old) == before
    after = content(conn, new)
    assert after.keys() == before.keys()
    # The shifts change hands; each note stays with its own person.
    assert after[(first, X)][:4] == before[(second, X)][:4] and after[(first, X)][4] == "自己的備註"
    assert after[(first, X)][5] == before[(second, X)][5]
    assert after[(second, X)][:4] == before[(first, X)][:4] and after[(second, X)][4] is None
    assert after[(second, X)][5] == []
    for key in before.keys() - {(first, X), (second, X)}:
        assert after[key] == before[key]
    assert snapshot(conn, first, X)["versionId"] == str(new)
    assert spans(snapshot(conn, second, X)) == [(at(X, 8), at(X, 12)), (at(X, 13), at(X, 17))]


def test_apply_spans_units_and_months(isolated_db):
    conn = isolated_db
    north, south = Ward(conn), Ward(conn)
    first, second = north.person(), south.person()
    later = date(2027, 4, 2)
    north.day_shift(first, X)
    south.preset(second, X, "OFF")
    south.day_shift(second, later)
    north.preset(first, later, "OFF")
    case = a_case(conn, first, north.unit)
    apply(conn, case, north.author, swap(conn, first, second, X) + swap(conn, first, second, later))
    for ward, day in ((north, X), (south, X), (north, later), (south, later)):
        assert [(no, status, source) for _, no, status, source in versions(conn, ward.unit, day.replace(day=1))] == [
            (1, "superseded", None), (2, "effective", case)]
    assert (snapshot(conn, first, X)["kind"], snapshot(conn, second, X)["kind"]) == ("off", "work")
    assert (snapshot(conn, first, later)["kind"], snapshot(conn, second, later)["kind"]) == ("work", "off")
    assert spans(snapshot(conn, first, later)) == [(at(later, 8), at(later, 12)), (at(later, 13), at(later, 17))]

    # Two changes in the same unit and month make one version.
    third, fourth = north.person(), north.person()
    north.versions[X.replace(day=1)] = versions(conn, north.unit, X.replace(day=1))[-1][0]
    north.day_shift(third, X)
    north.preset(fourth, X, "OFF")
    again = a_case(conn, third, north.unit)
    apply(conn, again, north.author, swap(conn, third, fourth, X))
    assert [(no, source) for _, no, _, source in versions(conn, north.unit, X.replace(day=1))] == [
        (1, None), (2, case), (3, again)]


def test_apply_refuses_a_changed_roster(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    first, second = ward.person(), ward.person()
    ward.day_shift(first, X)
    ward.preset(second, X, "OFF")
    changes = swap(conn, first, second, X)
    conn.execute("""
        UPDATE hr.roster_shift_segment SET ends_at = ends_at + interval '30 minutes'
        WHERE roster_day_id = (SELECT roster_day_id FROM hr.roster_day WHERE employee_id = %s AND work_date = %s)
          AND segment_no = 2
    """, (first, X))
    case = a_case(conn, first, ward.unit)
    assert refused(conn, case, ward.author, changes) == "班表已異動，請退回申請人。"
    assert [(no, status) for _, no, status, _ in versions(conn, ward.unit, X.replace(day=1))] == [(1, "effective")]


def test_apply_refuses_overlap(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    night, early = ward.person(), ward.person()
    following = X + timedelta(days=1)
    ward.shift(night, X, (at(X, 22), at(X, 30)))
    ward.preset(early, X, "OFF")
    ward.shift(early, following, (at(following, 5), at(following, 13)))
    case = a_case(conn, night, ward.unit)
    assert refused(conn, case, ward.author, swap(conn, night, early, X)) == "調班後會有時段重疊，請退回申請人。"
    # Starting when the night shift ends is not an overlap.
    conn.execute("""
        UPDATE hr.roster_shift_segment SET starts_at = starts_at + interval '1 hour'
        WHERE roster_day_id = (SELECT roster_day_id FROM hr.roster_day WHERE employee_id = %s AND work_date = %s)
    """, (early, following))
    apply(conn, case, ward.author, swap(conn, night, early, X))


def test_apply_waits_for_involved_drafts(isolated_db):
    conn = isolated_db
    ward, elsewhere = Ward(conn), Ward(conn)
    first, second, bystander = ward.person(), ward.person(), ward.person()
    month = X.replace(day=1)
    ward.day_shift(first, X)
    ward.preset(second, X, "OFF")
    ward.day_shift(bystander, X)
    pending = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, status, updated_by_employee_id)
        VALUES (%s, %s, 'submitted', %s) RETURNING version_id
    """, (elsewhere.unit, month, elsewhere.author)).fetchone()[0]
    conn.execute("INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'off')",
                 (pending, second, X + timedelta(days=5)))
    case = a_case(conn, first, ward.unit)
    changes = swap(conn, first, second, X)
    assert refused(conn, case, ward.author, changes) == "班表修改中，請待班表簽核完成後再處理。"

    # Someone else's draft in the same unit and month does not hold the case up, and keeps the exchange once it
    # takes effect.
    conn.execute("UPDATE hr.roster_version SET status = 'withdrawn' WHERE version_id = %s", (pending,))
    draft = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id)
        VALUES (%s, %s, 2, 'draft', %s) RETURNING version_id
    """, (ward.unit, month, ward.author)).fetchone()[0]
    conn.execute("INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'off')",
                 (draft, bystander, X))
    apply(conn, case, ward.author, changes)
    assert [(no, status) for _, no, status, _ in versions(conn, ward.unit, month)] == [
        (1, "superseded"), (2, "draft"), (3, "effective")]
    conn.execute("SELECT hr.roster_unit_carry_effective(%s)", (draft,))
    carried = content(conn, draft)
    assert (carried[(first, X)][0], carried[(second, X)][0], carried[(bystander, X)][0]) == ("off", "work", "off")


def test_source_case_column(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    case = a_case(conn, ward.author, ward.unit)
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("""
            INSERT INTO hr.roster_version(department_id, month_start, status, updated_by_employee_id, source_case_id)
            VALUES (%s, %s, 'draft', %s, %s)
        """, (ward.unit, X.replace(day=1), ward.author, case))


# --- 調班 and 代班人 requests, confirmations and the days they hold -------------------------------------------------

def today():
    return datetime.now(TAIPEI).date()


def plan(conn, person, day, target, target_day):
    return check(conn, "hr.shift_swap_plan(%s, %s, %s, %s)", person, day, target, target_day)


def swap_submit(conn, actor, day, target, target_day, **fields):
    return leave(conn, actor, "swapSubmit", date=day.isoformat(), targetId=target, targetDate=target_day.isoformat(),
                 **fields)


def whole(conn, actor, day, **fields):
    """A whole day shift (08:00–12:00, 13:00–17:00) taken as leave."""
    return ask(conn, actor, at(day, 8), at(day, 17), **fields)


def covers(*pairs):
    """The 代班人 of a leave: each (day, colleague) asks the colleague to cover that day's shift."""
    return [{"date": day.isoformat(), "employeeId": person} for day, person in pairs]


def leave_quote(conn, actor, starts, ends, **fields):
    return leave(conn, actor, "leaveQuote", startsAt=stamp(starts), endsAt=stamp(ends), **fields)


def cover_refused(day, problem, status=422):
    """A 代班人 problem as a leave reports it, after the date of the shift."""
    return {"status": status, "error": f"{day.month} 月 {day.day} 日：{problem}"}


def month_of(conn, actor, day):
    return check(conn, "hr.leave_request_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "leaves", "month": day.strftime("%Y-%m")}))


def application(conn, actor, day, case):
    return next(item for item in month_of(conn, actor, day)["applications"] if item["caseId"] == case)


def confirmation(conn, actor, case):
    return next((item for item in month_of(conn, actor, today())["confirmations"] if item["caseId"] == case), None)


def test_swap_plan_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = today() + timedelta(days=2), today() + timedelta(days=3)

    def pair(first_works=True, second_works=True, when=day):
        first, second = ward.person(), ward.person()
        for person, works, shift in ((first, first_works, ward.day_shift), (second, second_works, ward.late_shift)):
            if works is not None:
                shift(person, when) if works else ward.preset(person, when, "OFF")
        return first, second

    first, second = pair()
    same = plan(conn, first, day, second, day)
    assert same["problem"] is None and len(same["days"]) == 2 and len(same["changes"]) == 2
    assert [(c["employeeId"], c["before"]["employeeId"], c["after"]["employeeId"]) for c in same["changes"]] == [
        (first, first, second), (second, second, first)]

    yesterday = today() - timedelta(days=1)
    late = pair(when=yesterday)
    assert plan(conn, late[0], yesterday, late[1], yesterday)["problem"] == "調班日期不能早於今天。"
    assert plan(conn, first, day, first, day)["problem"] == "不能和自己調班。"
    gone, _ = pair()
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = current_date WHERE employee_id = %s",
                 (gone,))
    assert plan(conn, first, day, gone, day)["problem"] == "找不到可調班的在職同仁。"
    assert plan(conn, first, day, -1, day)["problem"] == "找不到可調班的在職同仁。"
    bare = pair(first_works=None)
    assert plan(conn, bare[0], day, bare[1], day)["problem"] == "這天沒有已生效的班表。"
    bare = pair(second_works=None)
    assert plan(conn, bare[0], day, bare[1], day)["problem"] == "對象這天沒有已生效的班表。"
    resting = pair(first_works=False)
    assert plan(conn, resting[0], day, resting[1], day)["problem"] == "這天沒有上班，不能調出。"
    resting = pair(second_works=False)
    assert plan(conn, resting[0], day, resting[1], day)["problem"] == "對象這天沒有上班，不能換。"

    # On two dates the two people trade a work day for a day off.
    mine, theirs = pair(second_works=False)
    ward.day_shift(theirs, other)
    ward.preset(mine, other, "OFF")
    apart = plan(conn, mine, day, theirs, other)
    assert apart["problem"] is None and len(apart["days"]) == 4 and len(apart["changes"]) == 4
    busy_target = pair()
    ward.day_shift(busy_target[1], other)
    ward.preset(busy_target[0], other, "OFF")
    assert plan(conn, busy_target[0], day, busy_target[1], other)["problem"] == "對象在你的調班日已有班，只能選同一天互換。"
    busy_self = pair(second_works=False)
    ward.day_shift(busy_self[1], other)
    ward.day_shift(busy_self[0], other)
    assert plan(conn, busy_self[0], day, busy_self[1], other)["problem"] == "你在對象的日期已有班，只能選同一天互換。"

    asked = pair()
    leave_row(conn, asked[0], "personal", 240, "submitted", starts=at(day, 8),
              shifts=[{"date": day.isoformat(), "minutes": 240, "whole": False}])
    assert plan(conn, asked[0], day, asked[1], day)["problem"] == "這班已有請假或補打卡申請，不能調班。"
    corrected = pair()
    conn.execute("""
        INSERT INTO hr.punch_correction(case_id, employee_id, work_date, snapshot, shift_start, shift_end, in_at, reason)
        VALUES (%s, %s, %s, '{}', %s, %s, %s, '忘了打卡')
    """, (a_case(conn, corrected[1], ward.unit, "punch_correction"), corrected[1], day, at(day, 8), at(day, 17), at(day, 8)))
    assert plan(conn, corrected[0], day, corrected[1], day)["problem"] == "這班已有請假或補打卡申請，不能調班。"

    night, early = ward.person(), ward.person()
    ward.shift(night, day, (at(day, 22), at(day, 30)))
    ward.day_shift(early, day)
    following = day + timedelta(days=1)
    ward.shift(early, following, (at(following, 5), at(following, 13)))
    assert plan(conn, night, day, early, day)["problem"] == "交換後會和前後一天的班重疊。"


def test_swap_people_and_dates(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, worker, resting, gone, unrostered = org.staff, org.other, ward.person(), ward.person(), ward.person()
    ward.day_shift(me, day)
    ward.late_shift(worker, day)
    ward.day_shift(gone, day)
    ward.preset(resting, day, "OFF")
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = current_date WHERE employee_id = %s",
                 (gone,))

    def people(when=day):
        result = check(conn, "hr.leave_request_request(%s, %s, NULL)", me,
                       Jsonb({"action": "swapPeople", "date": when.isoformat()}))
        return result if "status" in result else {entry["employeeId"]: entry for entry in result["people"]}

    listed = people()
    assert worker in listed and resting in listed
    assert me not in listed and gone not in listed and unrostered not in listed
    assert listed[worker] == {"employeeId": worker, "name": org.name(worker),
                              "unit": conn.execute("SELECT name FROM hr.department WHERE department_id = %s",
                                                   (ward.unit,)).fetchone()[0]}
    assert people(today() - timedelta(days=1)) == {"status": 422, "error": "調班日期不能早於今天。"}

    # Only the applicant's own unit: neither another unit nor the one above, whoever is on a roster there.
    south = Ward(conn)
    outsider = south.person()
    south.day_shift(outsider, day)
    ward.day_shift(org.chief, day)
    assert outsider not in people() and org.chief not in people()
    refusal = {"status": 422, "error": "只能和同單位的同仁調班，請重新整理後再選。"}
    for stranger in (outsider, org.chief):
        asked = {"date": day.isoformat(), "targetId": stranger}
        assert leave(conn, me, "swapDates", **asked) == refusal
        assert leave(conn, me, "swapQuote", targetDate=day.isoformat(), **asked) == refusal
        assert swap_submit(conn, me, day, stranger, day) == refusal
    assert conn.execute("SELECT count(*) FROM hr.shift_swap WHERE employee_id = %s", (me,)).fetchone()[0] == 0
    assert leave(conn, me, "swapDates", date=day.isoformat(), targetId=gone) == {
        "status": 422, "error": "找不到可調班的在職同仁。"}

    def dates(target):
        return check(conn, "hr.leave_request_request(%s, %s, NULL)", me,
                     Jsonb({"action": "swapDates", "date": day.isoformat(), "targetId": target}))

    both = dates(worker)
    assert both["mine"] == {"kind": "work", "code": None, "name": None,
                            "start": at(day, 8).isoformat(), "end": at(day, 17).isoformat()}
    assert [entry["date"] for entry in both["dates"]] == [day.isoformat()]
    swap_day, both_work, both_rest = (day + timedelta(days=n) for n in (1, 2, 3))
    ward.day_shift(resting, swap_day)
    ward.preset(me, swap_day, "OFF")
    ward.day_shift(resting, both_work)
    ward.day_shift(me, both_work)
    ward.preset(resting, both_rest, "OFF")
    ward.preset(me, both_rest, "OFF")
    offered = dates(resting)
    assert [entry["date"] for entry in offered["dates"]] == [swap_day.isoformat()]
    assert offered["dates"][0]["day"]["kind"] == "work"


def next_month(day):
    """A date of next month, so the dates of a test share one month and none is before today."""
    return (today().replace(day=1) + timedelta(days=40)).replace(day=day)


def test_days_left_blank_are_days_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(13)
    me, them, resting, idle = org.staff, org.other, ward.person(), ward.person()
    ward.day_shift(me, day)
    ward.day_shift(them, other)
    ward.preset(resting, day, "OFF")

    people = {entry["employeeId"] for entry in check(conn, "hr.leave_request_request(%s, %s, NULL)", me, Jsonb({
        "action": "swapPeople", "date": day.isoformat()}))["people"]}
    assert {them, resting} <= people and idle not in people
    covering = {entry["employeeId"] for entry in leave_quote(conn, me, at(day, 8), at(day, 17))["shifts"][0]["candidates"]}
    assert {them, resting} <= covering and idle not in covering
    offered = check(conn, "hr.leave_request_request(%s, %s, NULL)", me, Jsonb({
        "action": "swapDates", "date": day.isoformat(), "targetId": them}))
    assert [entry["date"] for entry in offered["dates"]] == [other.isoformat()]

    swapped = plan(conn, me, day, them, other)
    assert swapped["problem"] is None
    assert [(c["employeeId"], c["date"], c["before"]["kind"], c["before"].get("unscheduled"), c["after"]["kind"],
             c["after"].get("unscheduled")) for c in swapped["changes"]] == [
        (me, day.isoformat(), "work", None, "off", True), (them, day.isoformat(), "off", True, "work", None),
        (me, other.isoformat(), "off", True, "work", None), (them, other.isoformat(), "work", None, "off", True)]
    quote = check(conn, "hr.leave_request_request(%s, %s, NULL)", me, Jsonb({
        "action": "swapQuote", "date": day.isoformat(), "targetId": them, "targetDate": other.isoformat()}))
    assert quote["problem"] is None
    assert [(c["before"]["kind"], c["after"]["kind"]) for c in quote["changes"]] == [
        ("work", "off"), ("off", "work"), ("off", "work"), ("work", "off")]

    covered = leave_quote(conn, me, at(day, 8), at(day, 17), substitutes=covers((day, them)))
    assert covered["substitutes"]["problems"] == []
    assert [(c["employee"], c["before"]["kind"], c["after"]["kind"]) for c in covered["substitutes"]["changes"]] == [
        (org.name(them), "off", "work")]


def test_apply_fills_and_clears_days_left_blank(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(13)
    me, them = org.staff, org.other
    ward.preset(me, day, "A")
    ward.shift(them, other, (at(other, 22), at(other, 30)))
    old = ward.version(day)
    before = content(conn, old)
    case = a_case(conn, me, ward.unit, "shift_swap")
    apply(conn, case, ward.author, plan(conn, me, day, them, other)["changes"])

    (_, _, superseded, _), (new, _, effective, source) = versions(conn, ward.unit, day.replace(day=1))
    assert (superseded, effective, source) == ("superseded", "effective", case)
    assert content(conn, old) == before
    after = content(conn, new)
    assert set(after) == {(them, day), (me, other)}
    assert after[(them, day)][:4] == before[(me, day)][:4] and after[(them, day)][5] == []
    assert after[(me, other)][:4] == before[(them, other)][:4]
    assert after[(me, other)][5] == before[(them, other)][5] == [[at(other, 22), at(other, 30)]]
    assert snapshot(conn, me, day)["unscheduled"] is True and snapshot(conn, them, other)["unscheduled"] is True


def test_a_blank_day_given_a_kind_refuses(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = next_month(10)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.day_shift(cover, next_month(11))
    changes = check(conn, "hr.substitute_plan(%s, %s, %s)", me, Jsonb({"date": day.isoformat()}), cover)["changes"]
    conn.execute("INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'off')",
                 (ward.version(day), cover, day))
    assert refused(conn, a_case(conn, me, ward.unit), ward.author, changes) == "班表已異動，請退回申請人。"
    conn.execute("DELETE FROM hr.roster_day WHERE version_id = %s AND employee_id = %s AND work_date = %s",
                 (ward.version(day), cover, day))
    apply(conn, a_case(conn, me, ward.unit), ward.author, changes)
    taken = snapshot(conn, cover, day)
    assert taken["kind"] == "work" and "unscheduled" not in taken
    assert spans(taken) == [(at(day, 8), at(day, 12)), (at(day, 13), at(day, 17))]


def test_my_work_days(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    start = today()
    work, rest = start + timedelta(days=2), start + timedelta(days=3)
    after_next = (start.replace(day=1) + timedelta(days=62)).replace(day=1)
    ward.day_shift(me, start - timedelta(days=1))
    ward.day_shift(me, work)
    ward.preset(me, rest, "OFF")
    ward.day_shift(me, after_next)
    listed = month_of(conn, me, start)["workDays"]
    assert listed == [{"date": work.isoformat(), "day": {"kind": "work", "code": None, "name": None,
                                                         "start": at(work, 8).isoformat(), "end": at(work, 17).isoformat()}}]


def test_swap_submit_and_confirm(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = today() + timedelta(days=2), today() + timedelta(days=4)
    me, them = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(them, day, "OFF")
    ward.day_shift(them, other)
    ward.preset(me, other, "OFF")
    quote = check(conn, "hr.leave_request_request(%s, %s, NULL)", me, Jsonb({
        "action": "swapQuote", "date": day.isoformat(), "targetId": them, "targetDate": other.isoformat()}))
    assert quote["problem"] is None
    assert [(c["employee"], c["date"], c["before"]["kind"], c["after"]["kind"]) for c in quote["changes"]] == [
        (org.name(me), day.isoformat(), "work", "off"), (org.name(them), day.isoformat(), "off", "work"),
        (org.name(me), other.isoformat(), "off", "work"), (org.name(them), other.isoformat(), "work", "off")]
    assert swap_submit(conn, me, day, them, other, reason="x" * 201) == {"status": 422, "error": "調班說明最多 200 字。"}
    case = swap_submit(conn, me, day, them, other, reason="家裡有事")["caseId"]
    stored = conn.execute("SELECT days, reason, work_date, target_date FROM hr.shift_swap WHERE case_id = %s",
                          (int(case),)).fetchone()
    assert len(stored[0]) == 4 and stored[1:] == ("家裡有事", day, other)
    assert steps(conn, int(case))[0] == (1, them, "confirm", "waiting")
    waiting = confirmation(conn, them, case)
    assert (waiting["kind"], waiting["reason"], waiting["applicant"]["name"], len(waiting["changes"])) == (
        "swap", "家裡有事", org.name(me), 4)
    assert confirmation(conn, me, case) is None
    row = application(conn, me, day, case)
    assert (row["kind"], row["target"], row["assignee"], row["confirming"], row["status"], row["declined"]) == (
        "swap", org.name(them), org.name(them), True, "submitted", False)
    assert (row["date"], row["targetDate"]) == (day.isoformat(), other.isoformat())
    assert leave(conn, org.head, "swapConfirm", caseId=case) == {"status": 404, "error": "找不到這件待確認的申請。"}
    assert leave(conn, them, "swapConfirm", caseId=case) == {"caseId": case, "effective": False}
    assert itemgetter("assignee", "confirming")(application(conn, me, day, case)) == (org.name(org.head), False)
    assert confirmation(conn, them, case) is None
    seen = leave(conn, them, "leaveCase", caseId=case)
    assert (seen["type"], seen["swap"]["target"]["employeeId"], seen["swap"]["reason"]) == ("shift_swap", them, "家裡有事")
    assert len(seen["swap"]["changes"]) == 4

    third = ward.person()
    later = today() + timedelta(days=5)
    ward.day_shift(me, later)
    ward.late_shift(third, later)
    declined = swap_submit(conn, me, later, third, later)["caseId"]
    assert leave(conn, third, "swapDecline", caseId=declined) == {"status": 422, "error": "請填寫不同意的原因，最多 500 字。"}
    assert leave(conn, third, "swapDecline", caseId=declined, reason="那天有事") == {"caseId": declined, "effective": False}
    row = application(conn, me, later, declined)
    assert (row["status"], row["declined"]) == ("returned", True)


def test_substitute_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    assert whole(conn, me, day, substitutes=covers((day, me))) == cover_refused(day, "不能指定自己為代班人。")
    working = ward.person()
    ward.day_shift(working, day)
    assert whole(conn, me, day, substitutes=covers((day, working))) == cover_refused(day, "代班人這天已有班，不能代班。")
    gone = ward.person()
    ward.preset(gone, day, "OFF")
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = current_date WHERE employee_id = %s",
                 (gone,))
    assert whole(conn, me, day, substitutes=covers((day, gone))) == cover_refused(day, "找不到可代班的在職同仁。")
    unrostered = ward.person()
    assert whole(conn, me, day, substitutes=covers((day, unrostered))) == cover_refused(
        day, "代班人這天沒有已生效的班表。")
    # Only a colleague of the applicant's own unit covers.
    south = Ward(conn)
    stranger = south.person()
    south.preset(stranger, day, "OFF")
    assert whole(conn, me, day, substitutes=covers((day, stranger))) == cover_refused(day, "代班人要和你同單位。")

    following = day + timedelta(days=1)
    night, early = ward.person(), ward.person()
    ward.shift(night, day, (at(day, 22), at(day, 30)))
    ward.preset(early, day, "OFF")
    ward.shift(early, following, (at(following, 5), at(following, 13)))
    ward.preset(night, following, "OFF")
    assert ask(conn, night, at(day, 22), at(day, 30), substitutes=covers((day, early))) == cover_refused(
        day, "代班後會和代班人前後一天的班重疊。")

    yesterday = today() - timedelta(days=1)
    ward.day_shift(me, yesterday)
    ward.preset(cover, yesterday, "OFF")
    assert whole(conn, me, yesterday, substitutes=covers((yesterday, cover)), lateReason="忘了申請") == cover_refused(
        yesterday, "代班的班次不能早於今天。")

    # substitutes names shifts of the leave, each once, by date.
    wrong = {"status": 422, "error": "請檢查代班人。"}
    assert whole(conn, me, day, substitutes=cover) == wrong
    assert whole(conn, me, day, substitutes=[{"date": day.isoformat()}]) == wrong
    assert whole(conn, me, day, substitutes=covers((day, cover), (day, early))) == wrong
    assert whole(conn, me, day, substitutes=covers((following, cover))) == {
        "status": 422, "error": "代班的日期要是這次請假的班次。"}
    # A page from before 逐班代班人 still sends one substituteId, which would be lost.
    stale = {"status": 409, "error": "頁面已更新，請重新整理後再試。"}
    assert whole(conn, me, day, substituteId=cover) == stale
    assert leave_quote(conn, me, at(day, 8), at(day, 17), substituteId=cover) == stale

    quoted = leave_quote(conn, me, at(day, 8), at(day, 17), substitutes=covers((day, cover)))
    assert quoted["substitutes"]["problems"] == []
    assert [(c["employee"], c["before"]["kind"], c["after"]["kind"]) for c in quoted["substitutes"]["changes"]] == [
        (org.name(cover), "off", "work")]
    refused_quote = leave_quote(conn, me, at(day, 8), at(day, 17), substitutes=covers((day, working)))
    assert refused_quote["substitutes"]["problems"] == [{"date": day.isoformat(), "problem": "代班人這天已有班，不能代班。"}]
    # Each shift from today on lists the colleagues of the unit who could cover it on its own.
    plain = leave_quote(conn, me, at(day, 8), at(day, 17))
    assert plain["substitutes"] is None
    listed = {entry["employeeId"]: entry for entry in plain["shifts"][0]["candidates"]}
    assert set(listed) == {cover, early}
    assert listed[cover] == {"employeeId": cover, "name": org.name(cover), "unit": conn.execute(
        "SELECT name FROM hr.department WHERE department_id = %s", (ward.unit,)).fetchone()[0]}
    assert "candidates" not in leave_quote(conn, me, at(yesterday, 8), at(yesterday, 17))["shifts"][0]

    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    stored = conn.execute("""
        SELECT work_date, employee_id, before_day->>'kind', after_day->>'kind' FROM hr.leave_substitute WHERE case_id = %s
    """, (int(case),)).fetchall()
    assert stored == [(day, cover, "off", "work")]
    assert steps(conn, int(case))[0] == (1, cover, "confirm", "waiting")
    assert application(conn, me, day, case)["substitute"] == org.name(cover)
    # Busy now, the colleague is no longer offered for that day.
    asking = ward.person()
    ward.day_shift(asking, day)
    assert cover not in {entry["employeeId"] for entry in
                         leave_quote(conn, asking, at(day, 8), at(day, 17))["shifts"][0]["candidates"]}


def test_substitute_sees_no_leave_reason(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, kind="sick", reason="看醫生", substitutes=covers((day, cover)))["caseId"]
    waiting = confirmation(conn, cover, case)
    assert (waiting["kind"], waiting["reason"], len(waiting["changes"])) == ("substitute", None, 1)
    assert "type" not in waiting and "leave" not in waiting
    seen = leave(conn, cover, "leaveCase", caseId=case)["leave"]
    assert (seen["type"], seen["reason"], seen["lateReason"], seen["annual"]) == (None, None, None, None)
    assert [(entry["employeeId"], entry["name"], entry["status"], entry["change"]["after"]["kind"])
            for entry in seen["substitutes"]] == [(cover, org.name(cover), "waiting", "work")]
    assert leave(conn, me, "leaveCase", caseId=case)["leave"]["type"] == "sick"
    assert leave(conn, cover, "swapConfirm", caseId=case)["effective"] is False
    assert leave(conn, cover, "leaveCase", caseId=case)["leave"]["type"] is None
    managed = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                    Jsonb({"action": "approvalCase", "caseId": case}))
    assert (managed["leave"]["type"], managed["leave"]["reason"]) == ("sick", "看醫生")


def test_busy_days_and_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, them, third, cover, asker = org.staff, org.other, ward.person(), ward.person(), ward.person()
    ward.late_shift(me, day)
    for person in (them, third, asker):
        ward.day_shift(person, day)
    ward.preset(cover, day, "OFF")
    swap = swap_submit(conn, me, day, them, day)["caseId"]
    busy = {"status": 409, "error": "這天已有處理中的調班或代班。"}
    mine = {"status": 409, "error": "這班已有處理中的調班或代班申請。"}
    assert swap_submit(conn, me, day, third, day) == busy
    assert whole(conn, me, day, substitutes=covers((day, cover))) == mine
    assert whole(conn, them, day) == {"status": 409, "error": "這班已有處理中的調班或代班申請。"}
    assert ask(conn, them, at(day, 8), at(day, 10)) == {"status": 409, "error": "這班已有處理中的調班或代班申請。"}
    covered = whole(conn, asker, day, substitutes=covers((day, cover)))["caseId"]
    second = ward.person()
    ward.day_shift(second, day)
    assert whole(conn, second, day, substitutes=covers((day, cover))) == cover_refused(
        day, "代班人這天已有處理中的調班或代班。", 409)
    assert leave(conn, me, "leaveWithdraw", caseId=swap) == {"caseId": swap, "effective": False}
    assert "caseId" in whole(conn, them, day)
    assert leave(conn, asker, "leaveWithdraw", caseId=covered)["effective"] is False
    assert "caseId" in whole(conn, second, day, substitutes=covers((day, cover)))


def test_concurrent_substitutes(isolated_db):
    conn = isolated_db
    unit = conn.execute("INSERT INTO hr.department(name, parent_id) VALUES (%s, NULL) RETURNING department_id",
                        (f"Synthetic swap {uuid4().hex[:8]}",)).fetchone()[0]
    people = [conn.execute("""
        INSERT INTO hr.employee(employee_no, name, department_id) VALUES (%s, %s, %s) RETURNING employee_id
    """, (f"SW{uuid4().hex[:8].upper()}", f"Swap {n}", unit)).fetchone()[0] for n in range(3)]
    first, second, cover = people
    day = today() + timedelta(days=2)
    version = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, status, updated_by_employee_id, effective_at)
        VALUES (%s, %s, 'effective', %s, now()) RETURNING version_id
    """, (unit, day.replace(day=1), first)).fetchone()[0]
    for person, code in ((first, "D"), (second, "D"), (cover, "OFF")):
        conn.execute("""
            INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind, shift_code, shift_type_id,
              shift_type_version_id)
            SELECT %s, %s, %s, kind, code, shift_type_id, active_version_id FROM hr.roster_shift_type
            WHERE department_id IS NULL AND code = %s
        """, (version, person, day, code))
    starts, ends = conn.execute("""
        SELECT min(s.starts_at), max(s.ends_at) FROM hr.roster_day AS d CROSS JOIN hr.roster_day_segments(d) AS s
        WHERE d.version_id = %s AND d.employee_id = %s
    """, (version, first)).fetchone()
    conn.commit()

    def run(person):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = worker.execute("SELECT hr.leave_request_request(%s, %s, NULL)", (person, Jsonb({
                "action": "leaveSubmit", "type": "personal", "startsAt": stamp(starts), "endsAt": stamp(ends),
                "substitutes": covers((day, cover))}))).fetchone()[0]
            worker.commit()
            return result

    barrier = Barrier(2, timeout=10)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, [first, second]))
        assert sorted(result.get("status", 200) for result in results) == [200, 409]
        assert conn.execute("SELECT count(*) FROM hr.leave_substitute WHERE employee_id = %s",
                            (cover,)).fetchone()[0] == 1
    finally:
        conn.rollback()
        with conn.transaction():
            cases = "SELECT case_id FROM hr.approval_case WHERE employee_id = ANY(%s)"
            conn.execute(f"DELETE FROM hr.approval_case_event WHERE case_id IN ({cases})", (people,))
            conn.execute(f"DELETE FROM hr.approval_case_step WHERE case_id IN ({cases})", (people,))
            conn.execute(f"DELETE FROM hr.leave_substitute WHERE case_id IN ({cases})", (people,))
            conn.execute("DELETE FROM hr.leave_request WHERE employee_id = ANY(%s)", (people,))
            conn.execute("DELETE FROM hr.approval_case WHERE employee_id = ANY(%s)", (people,))
            conn.execute("DELETE FROM hr.roster_day WHERE version_id = %s", (version,))
            conn.execute("DELETE FROM hr.roster_version WHERE version_id = %s", (version,))
            conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = ANY(%s)", (people,))
            conn.execute("DELETE FROM hr.employee WHERE employee_id = ANY(%s)", (people,))
            conn.execute("DELETE FROM hr.department WHERE department_id = %s", (unit,))


def test_swap_resubmit_after_return(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, them = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(them, day, "OFF")
    other = day + timedelta(days=1)
    ward.day_shift(them, other)
    ward.preset(me, other, "OFF")
    case = swap_submit(conn, me, day, them, other)["caseId"]
    leave(conn, them, "swapConfirm", caseId=case)
    assert decide(conn, org.head, case, "return", 2, reason="請改日期")["effective"] is False
    again = swap_submit(conn, me, day, them, other, previousCaseId=case)["caseId"]
    assert steps(conn, int(again))[0] == (1, them, "confirm", "waiting")
    assert leave(conn, me, "leaveCase", caseId=again)["previousCaseId"] == case
    assert leave(conn, me, "leaveWithdraw", caseId=again)["effective"] is False
    assert swap_submit(conn, me, day, them, other, previousCaseId=case) == {
        "status": 422, "error": "找不到可重新送出的退回案件。"}


def test_leave_substitute_constraints(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=2)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "OFF")
    case = int(whole(conn, org.staff, day, substitutes=covers((day, org.other)))["caseId"])

    def insert(case, work_date, before):
        conn.execute("""
            INSERT INTO hr.leave_substitute(case_id, work_date, employee_id, before_day, after_day)
            VALUES (%s, %s, %s, %s, '{}')
        """, (case, work_date, org.head, Jsonb(before)))

    # One 代班人 a shift, each day kept whole, and only on a leave.
    for error, values in ((psycopg.errors.UniqueViolation, (case, day, {})),
                          (psycopg.errors.CheckViolation, (case, day + timedelta(days=1), [])),
                          (psycopg.errors.ForeignKeyViolation, (a_case(conn, org.staff, org.unit), day, {}))):
        with pytest.raises(error), conn.transaction():
            insert(*values)
    # The columns that held one 代班人 are gone.
    assert conn.execute("""
        SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'hr' AND table_name = 'leave_request' AND column_name LIKE 'substitute%'
    """).fetchone()[0] == 0


def later_month(day=None):
    """A day early in the month after next, so a few days after it stay in one month and after today."""
    return ((day or today()).replace(day=1) + timedelta(days=32)).replace(day=3)


def approve_route(conn, org, case):
    """The managers' steps after the colleague's confirmation: the head, then the chief notifying the hospital."""
    assert decide(conn, org.head, case, "approve", 2)["effective"] is False
    return decide(conn, org.chief, case, "approve", 3, hospital_action="notify")


def draft_days(conn, unit, month, people):
    days = conn.execute("SELECT days FROM hr.roster_workspace_draft(%s, %s, %s)",
                        (unit, month, Jsonb([{"employeeId": person} for person in people]))).fetchone()[0]
    return {(day["employeeId"], date.fromisoformat(day["date"])): day for day in days}


def sourced(conn, case):
    return conn.execute("SELECT count(*) FROM hr.roster_version WHERE source_case_id = %s", (int(case),)).fetchone()[0]


def test_swap_end_to_end(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me, them = org.staff, org.other
    day = today() + timedelta(days=2)
    other = (day.replace(day=1) + timedelta(days=32)).replace(day=2)
    ward.day_shift(me, day)
    ward.preset(them, day, "OFF")
    ward.shift(them, other, (at(other, 7), at(other, 15)))
    ward.preset(me, other, "OFF")
    case = swap_submit(conn, me, day, them, other, reason="家裡有事")["caseId"]
    assert inbox(conn, org.head)["waiting"] == []
    assert leave(conn, them, "swapConfirm", caseId=case)["effective"] is False
    card = inbox(conn, org.head)["waiting"][0]
    assert (card["kind"], card["caseId"], card["target"], card["date"], card["targetDate"]) == (
        "swap", case, org.name(them), day.isoformat(), other.isoformat())
    seen = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head, Jsonb({"action": "approvalCase", "caseId": case}))
    assert seen["type"] == "shift_swap" and len(seen["swap"]["changes"]) == 4
    assert approve_route(conn, org, case)["effective"] is True
    assert state(conn, int(case)) == ("approved", True)
    assert sourced(conn, case) == 2
    theirs = by_date(attendance(conn, them, day, day))[day]["shift"]
    assert (when(theirs["start"]), when(theirs["end"])) == (at(day, 8), at(day, 17))
    mine = by_date(attendance(conn, me, other, other))[other]["shift"]
    assert (when(mine["start"]), when(mine["end"])) == (at(other, 7), at(other, 15))
    for person in (me, them):
        for when_day in (day, other):
            source = draft_days(conn, org.unit, when_day.replace(day=1), [person])[(person, when_day)]["source"]
            assert (source["caseId"], source["kind"], source["people"]) == (case, "swap", [me, them])
            assert {org.head, org.chief} <= set(source["reviewers"]) and them not in source["reviewers"]


def test_substitute_end_to_end(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    assert leave(conn, cover, "swapConfirm", caseId=case)["effective"] is False
    assert approve_route(conn, org, case)["effective"] is True
    assert sourced(conn, case) == 1
    assert spans(snapshot(conn, cover, day)) == [(at(day, 8), at(day, 12)), (at(day, 13), at(day, 17))]
    assert spans(snapshot(conn, me, day)) == [(at(day, 8), at(day, 12)), (at(day, 13), at(day, 17))]
    assert by_date(attendance(conn, me, day, day))[day]["shift"]["leave"]["approved"]["whole"] is True
    days = draft_days(conn, org.unit, day.replace(day=1), [me, cover])
    assert "source" not in days[(me, day)]
    source = days[(cover, day)]["source"]
    assert (source["caseId"], source["kind"], source["people"]) == (case, "substitute", [me, cover])


def test_substitutes_by_shift(isolated_db):
    """Each shift of a leave has its own 代班人; one colleague on neighbouring days confirms once."""
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    first = later_month()
    second, third = first + timedelta(days=1), first + timedelta(days=2)
    me, cover, other = org.staff, org.other, ward.person()
    for day in (first, second, third):
        ward.day_shift(me, day)
        ward.preset(cover, day, "OFF")
        ward.preset(other, day, "OFF")
    # 10:00 on the first day to 15:00 on the third: part of the first and last shifts, all of the middle one.
    starts, ends = at(first, 10), at(third, 15)
    chosen = covers((third, other), (first, cover), (second, cover))
    quoted = leave_quote(conn, me, starts, ends, substitutes=chosen)
    assert quoted["substitutes"]["problems"] == []
    assert [(c["date"], c["employee"]) for c in quoted["substitutes"]["changes"]] == [
        (first.isoformat(), org.name(cover)), (second.isoformat(), org.name(cover)), (third.isoformat(), org.name(other))]
    assert [len(shift["candidates"]) for shift in quoted["shifts"]] == [2, 2, 2]
    case = ask(conn, me, starts, ends, substitutes=chosen)["caseId"]
    # Each colleague confirms once, in the order of the first shift they cover, before the managers.
    assert steps(conn, int(case))[:3] == [
        (1, cover, "confirm", "waiting"), (2, other, "confirm", "waiting"), (3, org.head, "approve", "waiting")]
    both = f"{org.name(cover)}、{org.name(other)}"
    listed = application(conn, me, first, case)
    assert (listed["substitute"], listed["assignee"], listed["confirming"]) == (both, both, True)
    # A colleague is shown only the shifts they would take.
    assert [c["date"] for c in confirmation(conn, cover, case)["changes"]] == [first.isoformat(), second.isoformat()]
    assert [c["date"] for c in confirmation(conn, other, case)["changes"]] == [third.isoformat()]

    def substitutes(actor):
        return [(entry["date"], entry["employeeId"], entry["status"])
                for entry in leave(conn, actor, "leaveCase", caseId=case)["leave"]["substitutes"]]

    assert substitutes(me) == [(first.isoformat(), cover, "waiting"), (second.isoformat(), cover, "waiting"),
                               (third.isoformat(), other, "waiting")]
    assert leave(conn, other, "swapConfirm", caseId=case)["effective"] is False
    assert [status for _, _, status in substitutes(me)] == ["waiting", "waiting", "confirmed"]
    assert leave(conn, other, "leaveCase", caseId=case)["leave"]["type"] is None
    assert inbox(conn, org.head)["waiting"] == []
    assert application(conn, me, first, case)["assignee"] == org.name(cover)
    assert leave(conn, cover, "swapConfirm", caseId=case)["effective"] is False
    card = inbox(conn, org.head)["waiting"][0]
    assert card["substitute"] == both
    managed = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                    Jsonb({"action": "approvalCase", "caseId": case}))
    assert {row["employeeId"] for row in managed["hours"]} == {me, cover, other}
    assert decide(conn, org.head, case, "approve", 3)["effective"] is False
    assert decide(conn, org.chief, case, "approve", 4, hospital_action="notify")["effective"] is True
    assert sourced(conn, case) == 1
    # The middle shift is covered whole; the first and last only for the hours the leave takes.
    assert spans(snapshot(conn, cover, first)) == [(at(first, 10), at(first, 12)), (at(first, 13), at(first, 17))]
    assert spans(snapshot(conn, cover, second)) == [(at(second, 8), at(second, 12)), (at(second, 13), at(second, 17))]
    assert spans(snapshot(conn, other, third)) == [(at(third, 8), at(third, 12)), (at(third, 13), at(third, 15))]
    days = draft_days(conn, org.unit, first.replace(day=1), [me, cover, other])
    assert [days[key]["source"]["people"] for key in ((cover, first), (cover, second), (other, third))] == [
        [me, cover], [me, cover], [me, other]]
    assert "source" not in days[(me, first)]


def test_one_substitute_on_neighbouring_days(isolated_db):
    """Shifts a colleague would take are checked together, so two of them cannot overlap each other."""
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    first = later_month()
    second = first + timedelta(days=1)
    me, cover, other = org.staff, org.other, ward.person()
    # Two shifts of the applicant that meet, which the roster editor would never save, make the overlap.
    ward.shift(me, first, (at(first, 22), at(first, 30)))
    ward.shift(me, second, (at(second, 5), at(second, 13)))
    for day in (first, second):
        ward.preset(cover, day, "OFF")
        ward.preset(other, day, "OFF")
    starts, ends = at(first, 22), at(second, 13)
    together = covers((first, cover), (second, cover))
    assert [entry["problem"] for entry in leave_quote(conn, me, starts, ends, substitutes=together)[
        "substitutes"]["problems"]] == ["代班人接下這幾天的班後會重疊。"] * 2
    assert ask(conn, me, starts, ends, substitutes=together) == cover_refused(first, "代班人接下這幾天的班後會重疊。")
    apart = covers((first, cover), (second, other))
    assert leave_quote(conn, me, starts, ends, substitutes=apart)["substitutes"]["problems"] == []


def test_partial_shift_cover(isolated_db):
    """A shift the leave takes only part of is covered by the same shift for just that part."""
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = later_month()
    me, cover = org.staff, org.other
    ward.preset(me, day, "D")
    ward.preset(cover, day, "OFF")
    mine = snapshot(conn, me, day)
    starts = datetime.fromisoformat(mine["segments"][0]["start"]) + timedelta(hours=1)
    ends = datetime.fromisoformat(mine["segments"][-1]["end"])
    quoted = leave_quote(conn, me, starts, ends, substitutes=covers((day, cover)))
    assert quoted["shifts"][0]["whole"] is False and quoted["substitutes"]["problems"] == []
    change = quoted["substitutes"]["changes"][0]
    assert (change["after"]["kind"], change["after"]["code"]) == ("work", "D")
    assert (datetime.fromisoformat(change["after"]["start"]), datetime.fromisoformat(change["after"]["end"])) == (
        starts, ends)
    case = ask(conn, me, starts, ends, substitutes=covers((day, cover)))["caseId"]
    leave(conn, cover, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    taken = snapshot(conn, cover, day)
    assert (taken["kind"], taken["code"], taken["shiftTypeId"], taken["shiftTypeVersionId"]) == (
        "work", "D", mine["shiftTypeId"], None)
    assert spans(taken)[0][0] == starts and spans(taken)[-1][1] == ends
    assert spans(snapshot(conn, me, day)) == spans(mine)


def test_blocked_approval_keeps_the_case_open(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, them = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(them, day, "E")
    case = swap_submit(conn, me, day, them, day)["caseId"]
    leave(conn, them, "swapConfirm", caseId=case)
    assert decide(conn, org.head, case, "approve", 2)["effective"] is False
    conn.execute("""
        UPDATE hr.roster_day AS d SET shift_code = t.code, shift_type_id = t.shift_type_id,
          shift_type_version_id = t.active_version_id
        FROM hr.roster_shift_type AS t
        WHERE t.department_id IS NULL AND t.code = 'D' AND d.employee_id = %s AND d.work_date = %s
    """, (them, day))
    assert decide(conn, org.chief, case, "approve", 3, hospital_action="notify") == {
        "status": 409, "error": "班表已異動，請退回申請人。"}
    assert state(conn, int(case)) == ("submitted", False)
    assert steps(conn, int(case))[2] == (3, org.chief, "approve", "waiting")
    assert sourced(conn, case) == 0
    assert decide(conn, org.chief, case, "return", 3, reason="班表已改")["effective"] is False
    assert state(conn, int(case))[0] == "returned"


def test_approval_after_the_day_still_applies(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() - timedelta(days=1)
    me, them = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(them, day, "E")
    before = snapshot(conn, them, day)
    case = open_confirmed(conn, me, them, case_type="shift_swap")
    conn.execute("""
        INSERT INTO hr.shift_swap(case_id, employee_id, work_date, target_employee_id, target_date, days)
        VALUES (%s, %s, %s, %s, %s, %s)
    """, (case, me, day, them, day, Jsonb([snapshot(conn, me, day), before])))
    assert leave(conn, them, "swapConfirm", caseId=str(case))["effective"] is False
    assert approve_route(conn, org, case)["effective"] is True
    assert sourced(conn, case) == 1
    assert spans(snapshot(conn, me, day)) == spans(before)


def test_identity_switch_swaps(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, them = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(them, day, "E")
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)

    def switch(token, action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (admin_login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    token = token_hash()
    key = switch(token, "start", employeeId=me)["switchId"]
    fields = {"date": day.isoformat(), "targetId": them, "targetDate": day.isoformat()}
    assert switch(token, "swapPeople", date=day.isoformat()) == leave(conn, me, "swapPeople", date=day.isoformat())
    assert switch(token, "swapDates", date=day.isoformat(), targetId=them) == leave(
        conn, me, "swapDates", date=day.isoformat(), targetId=them)
    assert switch(token, "swapQuote", **fields)["problem"] is None
    assert switch(token, "swapSubmit", switchId="1", **fields) == {
        "status": 409, "error": "驗收身分已變更，請重新載入再操作。"}
    case = switch(token, "swapSubmit", switchId=key, **fields)["caseId"]
    assert conn.execute("SELECT employee_id, switch_id FROM hr.approval_case WHERE case_id = %s",
                        (int(case),)).fetchone() == (me, int(key))

    other = token_hash()
    second = switch(other, "start", employeeId=them)["switchId"]
    assert switch(other, "swapDecline", switchId=key, caseId=case, reason="不行") == {
        "status": 409, "error": "驗收身分已變更，請重新載入再操作。"}
    assert switch(other, "swapConfirm", switchId=second, caseId=case) == {"caseId": case, "effective": False}
    assert conn.execute("SELECT actor_id, switch_id FROM hr.approval_case_event WHERE case_id = %s AND action = 'confirm'",
                        (int(case),)).fetchall() == [(them, int(second))]
    confirmed = next(event for event in leave(conn, me, "leaveCase", caseId=case)["events"]
                     if event["action"] == "confirm")
    assert (confirmed["operatorId"], confirmed["operatedBy"]) == (admin, org.name(admin))


def test_shift_swap_privileges(isolated_db):
    conn = isolated_db
    names = ["approval_case_open", "case_month_hours", "employee_month_minutes", "roster_case_apply",
             "roster_case_busy", "roster_case_changes", "roster_case_overlap", "roster_change_labels",
             "roster_day_content", "roster_day_label", "roster_effective_day", "roster_swap_changes",
             "shift_swap_card", "shift_swap_detail", "shift_swap_plan", "shift_swap_request", "substitute_plan"]
    functions = conn.execute("""
        SELECT p.proname, bool_or(p.prosecdef), coalesce(array_agg(DISTINCT r.rolname::text)
          FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) AND r.rolname = ANY(%s)
        GROUP BY p.proname ORDER BY p.proname
    """, (names, list(WEB_ROLES))).fetchall()
    assert functions == [(name, False, []) for name in names]
    tables = conn.execute("""
        SELECT c.relname::text, c.relrowsecurity, pg_get_userbyid(c.relowner), coalesce(array_agg(r.rolname::text)
          FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid IN ('hr.shift_swap'::regclass, 'hr.leave_substitute'::regclass) AND r.rolname = ANY(%s)
        GROUP BY c.relname, c.relrowsecurity, c.relowner ORDER BY c.relname
    """, (list(WEB_ROLES),)).fetchall()
    assert tables == [("leave_substitute", True, "hr", []), ("shift_swap", True, "hr", [])]


def test_existing_roster_reads_unchanged(isolated_db):
    conn = isolated_db
    source = (ROOT / "database/migrations/20261204165015_add_roster_unit_view.sql").read_text(encoding="utf-8")
    start = source.index("CREATE OR REPLACE FUNCTION hr.roster_workspace_draft(")
    body = source[start:source.index("$function$;", start) + len("$function$;")]
    conn.execute(body.replace("hr.roster_workspace_draft(", "hr.test_workspace_draft_before(", 1))
    ward = Ward(conn)
    first, second = ward.person(), ward.person()
    month = X.replace(day=1)
    ward.day_shift(first, X)
    ward.preset(second, X, "N")
    ward.preset(first, X + timedelta(days=1), "OFF")
    ward.shift(second, month - timedelta(days=1), (at(month - timedelta(days=1), 22), at(month, 6)))
    conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, status, version_no, updated_by_employee_id)
        VALUES (%s, %s, 'draft', 2, %s)
    """, (ward.unit, month, ward.author))
    people = Jsonb([{"employeeId": first}, {"employeeId": second}])
    for period in (month, month - timedelta(days=1)):
        now = conn.execute("SELECT revision, days FROM hr.roster_workspace_draft(%s, %s, %s)",
                           (ward.unit, period.replace(day=1), people)).fetchone()
        then = conn.execute("SELECT revision, days FROM hr.test_workspace_draft_before(%s, %s, %s)",
                            (ward.unit, period.replace(day=1), people)).fetchone()
        assert now == then and now[1]


def test_month_minutes(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    month = date(2027, 3, 1)

    def minutes(period, exclude=None):
        return check(conn, "hr.employee_month_minutes(%s, %s, %s)", person, period, exclude)

    first, second = date(2027, 3, 10), date(2027, 3, 11)
    ward.day_shift(person, first)
    ward.day_shift(person, second)
    assert minutes(month) == {"workMinutes": 960, "leaveMinutes": 0}
    eve = month - timedelta(days=1)
    ward.shift(person, eve, (at(eve, 22), at(eve, 30)))
    assert minutes(month)["workMinutes"] == 1320
    assert minutes(eve.replace(day=1))["workMinutes"] == 120
    taken = leave_row(conn, person, "personal", 120, "approved", starts=at(first, 8), closed_at=datetime.now(TAIPEI))
    leave_row(conn, person, "personal", 240, "submitted", starts=at(second, 8))
    assert minutes(month) == {"workMinutes": 1320, "leaveMinutes": 120}
    assert minutes(month, taken)["leaveMinutes"] == 0


def test_case_month_hours(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    base = later_month()
    period = base.strftime("%Y-%m")

    def hours(case):
        return [(row["employeeId"], row["month"], row["scheduledBefore"], row["scheduledAfter"], row["leaveBefore"],
                 row["leaveAfter"]) for row in check(conn, "hr.case_month_hours(%s)", int(case))]

    resting = ward.person()
    ward.day_shift(resting, base)
    case = whole(conn, resting, base)["caseId"]
    assert hours(case) == [(resting, period, 480, 480, 0, 480)]
    first = check(conn, "hr.case_month_hours(%s)", int(case))[0]
    assert first["employee"] == org.name(resting)
    approve_all(conn, org, case)
    assert hours(case) == [(resting, period, 480, 480, 0, 480)]

    me, them = ward.person(), ward.person()
    later = base + timedelta(days=2)
    ward.day_shift(me, base)
    ward.preset(them, base, "OFF")
    ward.shift(them, later, (at(later, 8), at(later, 14)))
    ward.preset(me, later, "OFF")
    # Set up before the swap is approved: that supersedes the version these rows are written into.
    asking, cover = ward.person(), ward.person()
    covered = base + timedelta(days=5)
    ward.day_shift(asking, covered)
    ward.preset(cover, covered, "OFF")
    swapped = swap_submit(conn, me, base, them, later)["caseId"]
    expected = [(me, period, 480, 360, 0, 0), (them, period, 360, 480, 0, 0)]
    assert hours(swapped) == expected
    leave(conn, them, "swapConfirm", caseId=swapped)
    assert approve_route(conn, org, swapped)["effective"] is True
    assert hours(swapped) == expected

    substituted = whole(conn, asking, covered, substitutes=covers((covered, cover)))["caseId"]
    assert hours(substituted) == [(asking, period, 480, 480, 0, 480), (cover, period, 0, 480, 0, 0)]


def test_month_hours_visibility(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    leave(conn, cover, "swapConfirm", caseId=case)

    def managed(actor, kind):
        return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor,
                     Jsonb({"action": "approvalCase", "caseId": case}))[kind]

    assert [row["employeeId"] for row in managed(org.head, "hours")] == [me, cover]
    assert leave(conn, me, "leaveCase", caseId=case)["hours"] is None
    assert leave(conn, cover, "leaveCase", caseId=case)["hours"] is None

    them = ward.person()
    later = day + timedelta(days=1)
    ward.day_shift(me, later)
    ward.preset(them, later, "E")
    swapped = swap_submit(conn, me, later, them, later)["caseId"]
    leave(conn, them, "swapConfirm", caseId=swapped)
    assert len(check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                     Jsonb({"action": "approvalCase", "caseId": swapped}))["hours"]) == 2
    assert leave(conn, them, "leaveCase", caseId=swapped)["hours"] is None
    assert leave(conn, me, "leaveCase", caseId=swapped)["hours"] is None
