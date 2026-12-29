"""Find the approvals and confirmations waiting on someone and record each notification email, with synthetic units,
cases and rosters in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
from threading import Barrier
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from test_employee_maintenance import (
    WEB_ROLES, assign, connection, department, employee, hospital, isolated_db, make_admin, sign_in, token_hash,
)
from test_leave_requests import leave
from test_my_attendance import at, when
from test_punch_corrections import Org, open_case, review
from test_roster_aggregation import MONTH, org, request, save_off_day, submit_person  # noqa: F401 (org is a fixture)
from test_shift_swaps import covers, swap_submit, today, whole


def address():
    return f"mail-{uuid4().hex[:12]}@example.test"


def give_email(conn, person, value=None):
    value = address() if value is None else value
    conn.execute("UPDATE hr.employee SET email = %s WHERE employee_id = %s", (value, person))
    return value


def due(conn, *people):
    return conn.execute("""
        SELECT event_key, recipient_id, kind, case_id, item FROM hr.email_due_items()
        WHERE recipient_id = ANY(%s) ORDER BY event_key, recipient_id
    """, (list(people),)).fetchall()


def waiting(conn, *people):
    """What waits on them, without the progress of what they sent (test_progress_notices.py)."""
    return [row for row in due(conn, *people) if row[2] != "progress"]


def due_keys(conn, *people):
    return [(key, recipient, kind) for key, recipient, kind, _, _ in waiting(conn, *people)]


def begin(conn, login=None, failure=None):
    return conn.execute("SELECT hr.email_dispatch_begin(%s, %s)", (login, failure)).fetchone()[0]


def finish(conn, run, results):
    return conn.execute("SELECT hr.email_dispatch_finish(%s, %s)", (int(run), Jsonb(results))).fetchone()[0]


def message_to(result, mail):
    """The message a dispatch run gives one address, if any; the run also holds other people's messages."""
    found = [message for message in result["messages"] if message["to"] == mail]
    assert len(found) <= 1
    return found[0] if found else None


def outcome(message, ok=True):
    if ok:
        return {"messageId": message["messageId"], "ok": True, "subject": "主旨", "providerId": "<id@example.test>"}
    return {"messageId": message["messageId"], "ok": False, "subject": "主旨", "error": "收件地址無效（EENVELOPE）"}


def notification(conn, person, key):
    return conn.execute("""
        SELECT status, attempts, message_id FROM hr.email_notification WHERE recipient_id = %s AND event_key = %s
    """, (person, key)).fetchone()


def unit_name(conn, unit):
    return conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (unit,)).fetchone()[0]


def head_waiting(conn):
    """A correction waiting on the unit head, who has an email address."""
    org = Org(conn)
    mail = give_email(conn, org.head)
    return org, open_case(conn, org.staff), mail


def drop_people(conn, people, units):
    """Takes away the committed people of a test, with their cases, and the units left empty."""
    cases = "SELECT case_id FROM hr.approval_case WHERE employee_id = ANY(%s)"
    conn.execute(f"DELETE FROM hr.approval_case_event WHERE case_id IN ({cases})", (people,))
    conn.execute(f"DELETE FROM hr.approval_case_step WHERE case_id IN ({cases})", (people,))
    conn.execute("DELETE FROM hr.approval_case WHERE employee_id = ANY(%s)", (people,))
    conn.execute("DELETE FROM hr.department_manager WHERE employee_id = ANY(%s)", (people,))
    conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = ANY(%s)", (people,))
    conn.execute("DELETE FROM hr.line_binding_event WHERE binding_id IN (SELECT binding_id FROM hr.employee_line_binding "
                 "WHERE employee_id = ANY(%s))", (people,))
    conn.execute("DELETE FROM hr.employee_line_binding WHERE employee_id = ANY(%s)", (people,))
    conn.execute("DELETE FROM hr.employee WHERE employee_id = ANY(%s)", (people,))
    for unit in units:
        conn.execute("DELETE FROM hr.department WHERE department_id = %s", (unit,))


# --- What is waiting on whom ------------------------------------------------------------------------------------------

def test_manager_steps_are_due_once_nothing_waits_before(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    people = (org.head, org.chief, org.executive, org.staff)
    assert due_keys(conn, *people) == [(f"case:{case}:1", org.head, "punch_correction")]
    [(_, _, _, case_id, item)] = due(conn, org.head)
    submitted = conn.execute("SELECT submitted_at FROM hr.approval_case WHERE case_id = %s", (case,)).fetchone()[0]
    assert case_id == case
    assert (item["key"], item["kind"], item["caseId"], item["path"], item["applicant"], item["unit"]) == (
        f"case:{case}:1", "punch_correction", str(case), f"/approvals?type=corrections&case={case}",
        org.name(org.staff), unit_name(conn, org.unit))
    assert when(item["submittedAt"]) == submitted
    review(conn, org.head, case, "approve", 1)
    # The hospital's step waits for the department to decide whether it approves or is told, so it is never due.
    assert due_keys(conn, *people) == [(f"case:{case}:2", org.chief, "punch_correction")]


def test_confirmers_are_due_before_managers(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, later = today() + timedelta(days=2), today() + timedelta(days=5)
    me, cover, third = org.staff, org.other, ward.person()
    people = (org.head, org.chief, cover, third, me)
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = int(whole(conn, me, day, substitutes=covers((day, cover)))["caseId"])
    assert due_keys(conn, *people) == [(f"case:{case}:1", cover, "leave_confirm")]
    assert due(conn, cover)[0][4]["path"] == f"/leave?case={case}"
    assert leave(conn, cover, "swapConfirm", caseId=str(case))["effective"] is False
    [(key, recipient, kind, _, item)] = waiting(conn, *people)
    assert (key, recipient, kind, item["path"]) == (f"case:{case}:2", org.head, "leave", f"/approvals?type=leave&case={case}")
    assert (item["details"]["type"], item["details"]["substitute"]) == ("personal", org.name(cover))

    ward.day_shift(me, later)
    ward.late_shift(third, later)
    swap = int(swap_submit(conn, me, later, third, later)["caseId"])
    [(key, recipient, kind, _, item)] = [row for row in waiting(conn, *people) if row[3] == swap]
    assert (key, recipient, kind, item["path"]) == (f"case:{swap}:1", third, "swap_confirm", f"/leave?case={swap}")
    assert item["details"] == {"date": later.isoformat(), "targetDate": later.isoformat(), "target": org.name(third)}


def test_substitute_item_hides_the_leave_type(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=2)
    me, cover = org.staff, org.other
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    whole(conn, me, day, kind="sick", reason="看醫生", substitutes=covers((day, cover)))
    [(_, _, kind, _, item)] = due(conn, cover)
    assert (kind, item["applicant"], list(item["details"])) == ("leave_confirm", org.name(me), ["shifts"])
    [shift] = item["details"]["shifts"]
    assert shift["date"] == day.isoformat()
    assert set(shift["day"]) == {"kind", "code", "name", "start", "end"}
    assert (shift["day"]["kind"], when(shift["day"]["start"]), when(shift["day"]["end"])) == ("work", at(day, 8), at(day, 17))
    text = json.dumps(item, ensure_ascii=False)
    assert "sick" not in text and "看醫生" not in text


def test_roster_cases_and_ready_units_are_due(org):
    conn, _, pediatrics, hospital_head, acting, manager, first, second, _ = org
    people = (hospital_head, acting, manager, first, second)
    assert save_off_day(conn, first, pediatrics, first, 0)["revision"] == 1
    assert submit_person(conn, first, pediatrics, first, 1)["submissionId"]
    assert save_off_day(conn, second, pediatrics, second, 1)["revision"] == 2
    assert submit_person(conn, second, pediatrics, second, 2)["submissionId"]
    submissions = dict(conn.execute("""
        SELECT employee_id, submission_id FROM hr.roster_member_submission
        WHERE department_id = %s AND month_start = %s AND status = 'submitted'
    """, (pediatrics, MONTH)).fetchall())
    names = dict(conn.execute("SELECT employee_id, name FROM hr.employee WHERE employee_id = ANY(%s)",
                              ([first, second],)).fetchall())
    rows = due(conn, *people)
    assert sorted((key, recipient, kind, case_id) for key, recipient, kind, case_id, _ in rows) == sorted(
        (f"roster_submission:{submissions[person]}", manager, "roster_send", None) for person in (first, second))
    for key, _, _, _, item in rows:
        person = next(p for p, s in submissions.items() if key == f"roster_submission:{s}")
        assert (item["caseId"], item["path"], item["applicant"], item["unit"]) == (
            None, f"/approvals?month=2026-12&unit={pediatrics}#review-stage-title", names[person], "Test roster group")
        assert item["details"] == {"unitId": pediatrics, "month": "2026-12", "member": names[person]}

    case = int(request(conn, manager, "aggregate", scope="unit", unitId=pediatrics, month="2026-12")["caseId"])
    position = conn.execute("""
        SELECT min(position) FROM hr.roster_approval_step WHERE case_id = %s AND status = 'waiting' AND action = 'approve'
    """, (case,)).fetchone()[0]
    [(key, recipient, kind, case_id, item)] = waiting(conn, *people)
    assert (key, recipient, kind, case_id) == (f"roster_case:{case}:{position}", acting, "roster_approve", case)
    assert (item["caseId"], item["path"], item["details"]) == (
        str(case), f"/approvals?month=2026-12&case={case}&from=inbox", {"month": "2026-12", "units": ["Test roster group"]})


def test_inactive_or_blocked_steps_are_not_due(isolated_db):
    conn = isolated_db
    org = Org(conn)
    blocked = open_case(conn, org.staff)
    assert due_keys(conn, org.head) == [(f"case:{blocked}:1", org.head, "punch_correction")]
    conn.execute("UPDATE hr.approval_case SET block_reason = '院級簽核人尚未設定。' WHERE case_id = %s", (blocked,))
    assert due_keys(conn, org.head) == []
    inactive = open_case(conn, org.other)
    assert due_keys(conn, org.head) == [(f"case:{inactive}:1", org.head, "punch_correction")]
    conn.execute("UPDATE hr.department_manager SET end_date = current_date - 1 WHERE employee_id = %s", (org.head,))
    assert due_keys(conn, org.head, org.chief) == []


# --- Dispatch runs ----------------------------------------------------------------------------------------------------

def test_dispatch_sends_each_item_once(isolated_db):
    conn = isolated_db
    org = Org(conn)
    mail = address()
    give_email(conn, org.head, f"  {mail.upper()} ")
    case = open_case(conn, org.staff)
    first = begin(conn)
    assert first["failure"] is None and first["found"] >= 1
    message = message_to(first, mail)
    assert (message["name"], [item["key"] for item in message["items"]]) == (org.name(org.head), [f"case:{case}:1"])
    summary = finish(conn, first["runId"], [outcome(message)])
    assert (summary["runId"], summary["failure"], summary["sent"]) == (first["runId"], None, conn.execute("""
        SELECT count(*) FROM hr.email_message WHERE run_id = %s AND status = 'sent'
    """, (int(first["runId"]),)).fetchone()[0])
    assert message_to(begin(conn), mail) is None
    assert notification(conn, org.head, f"case:{case}:1") == ("sent", 0, int(message["messageId"]))
    assert conn.execute("""
        SELECT status, address, subject, provider_id, sent_at IS NOT NULL, error, run_id FROM hr.email_message
        WHERE message_id = %s
    """, (int(message["messageId"]),)).fetchone() == ("sent", mail, "主旨", "<id@example.test>", True, None, int(first["runId"]))
    assert conn.execute("SELECT finished_at IS NOT NULL FROM hr.email_run WHERE run_id = %s",
                        (int(first["runId"]),)).fetchone() == (True,)
    # Finishing the run again changes nothing.
    assert finish(conn, first["runId"], [outcome(message, ok=False)]) == summary
    assert notification(conn, org.head, f"case:{case}:1")[:2] == ("sent", 0)


def test_items_merge_into_one_message_per_recipient(isolated_db):
    conn = isolated_db
    org, first, mail = head_waiting(conn)
    second = open_case(conn, org.other)
    message = message_to(begin(conn), mail)
    assert sorted(item["key"] for item in message["items"]) == sorted([f"case:{first}:1", f"case:{second}:1"])
    assert conn.execute("SELECT count(*) FROM hr.email_message WHERE recipient_id = %s", (org.head,)).fetchone()[0] == 1


def test_missing_email_waits_and_sends_once_added(isolated_db):
    conn = isolated_db
    org = Org(conn)
    give_email(conn, org.head, "   ")
    case = open_case(conn, org.staff)
    key = f"case:{case}:1"
    for _ in range(2):
        result = begin(conn)
        assert result["noEmail"] >= 1
        assert notification(conn, org.head, key) == ("no_email", 0, None)
    assert conn.execute("SELECT count(*) FROM hr.email_message WHERE recipient_id = %s", (org.head,)).fetchone()[0] == 0
    mail = give_email(conn, org.head)
    message = message_to(begin(conn), mail)
    assert [item["key"] for item in message["items"]] == [key]
    assert notification(conn, org.head, key) == ("queued", 0, int(message["messageId"]))


def test_failures_retry_up_to_three_times(isolated_db):
    conn = isolated_db
    org, case, mail = head_waiting(conn)
    key = f"case:{case}:1"
    for attempt in (1, 2, 3):
        result = begin(conn)
        summary = finish(conn, result["runId"], [outcome(message_to(result, mail), ok=False)])
        assert summary["failed"] >= 1
        assert notification(conn, org.head, key)[:2] == ("failed", attempt)
    assert message_to(begin(conn), mail) is None
    assert notification(conn, org.head, key)[:2] == ("failed", 3)
    assert conn.execute("SELECT status, error FROM hr.email_message WHERE recipient_id = %s ORDER BY message_id",
                        (org.head,)).fetchall() == [("failed", "收件地址無效（EENVELOPE）")] * 3


def test_handled_items_are_not_sent(isolated_db):
    conn = isolated_db
    org, case, mail = head_waiting(conn)
    key = f"case:{case}:1"
    result = begin(conn)
    finish(conn, result["runId"], [outcome(message_to(result, mail), ok=False)])
    review(conn, org.head, case, "approve", 1)
    assert due_keys(conn, org.head) == []
    assert message_to(begin(conn), mail) is None
    assert notification(conn, org.head, key)[:2] == ("failed", 1)


def test_gmail_failure_claims_nothing(isolated_db):
    conn = isolated_db
    org, case, mail = head_waiting(conn)
    reason = "Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD（EAUTH）"
    failed = begin(conn, failure=reason)
    assert (failed["failure"], failed["messages"], failed["found"]) == (reason, [], 0)
    assert conn.execute("""
        SELECT trigger, finished_at IS NOT NULL, failure, found, sent, failed FROM hr.email_run WHERE run_id = %s
    """, (int(failed["runId"]),)).fetchone() == ("schedule", True, reason, 0, 0, 0)
    assert notification(conn, org.head, f"case:{case}:1") is None
    assert [item["key"] for item in message_to(begin(conn), mail)["items"]] == [f"case:{case}:1"]


def test_stale_sending_counts_as_a_failure(isolated_db):
    conn = isolated_db
    org, case, mail = head_waiting(conn)
    key = f"case:{case}:1"
    first = message_to(begin(conn), mail)
    conn.execute("UPDATE hr.email_message SET created_at = statement_timestamp() - interval '31 minutes' WHERE message_id = %s",
                 (int(first["messageId"]),))
    second = message_to(begin(conn), mail)
    assert second["messageId"] != first["messageId"]
    assert conn.execute("SELECT status, error FROM hr.email_message WHERE message_id = %s",
                        (int(first["messageId"]),)).fetchone() == ("failed", "寄送逾時，未收到結果")
    assert notification(conn, org.head, key) == ("queued", 1, int(second["messageId"]))
    # A message still being sent within the half hour is left alone.
    conn.execute("UPDATE hr.email_message SET created_at = statement_timestamp() - interval '29 minutes' WHERE message_id = %s",
                 (int(second["messageId"]),))
    assert message_to(begin(conn), mail) is None
    assert notification(conn, org.head, key) == ("queued", 1, int(second["messageId"]))


def test_concurrent_runs_claim_once(isolated_db):
    conn = isolated_db
    new_hospital = conn.execute("SELECT NOT EXISTS (SELECT 1 FROM hr.department WHERE department_id = 1)").fetchone()[0]
    hospital(conn)
    unit = department(conn, 1)
    executive, head, staff = employee(conn, 1), employee(conn, unit), employee(conn, unit)
    people = [executive, head, staff]
    assign(conn, 1, executive, "deputy")
    assign(conn, unit, head)
    mail = give_email(conn, head)
    case = open_case(conn, staff)
    conn.commit()
    runs = []

    def run(_):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = worker.execute("SELECT hr.email_dispatch_begin(NULL, NULL)").fetchone()[0]
            worker.commit()
            runs.append(int(result["runId"]))
            return result

    barrier = Barrier(2, timeout=10)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, range(2)))
        assert sorted(message_to(result, mail) is not None for result in results) == [False, True]
        assert conn.execute("SELECT count(*) FROM hr.email_message WHERE recipient_id = %s", (head,)).fetchone()[0] == 1
        assert conn.execute("SELECT status FROM hr.email_notification WHERE recipient_id = %s AND event_key = %s",
                            (head, f"case:{case}:1")).fetchall() == [("queued",)]
    finally:
        conn.rollback()
        with conn.transaction():
            messages = "SELECT message_id FROM hr.email_message WHERE run_id = ANY(%s)"
            conn.execute(f"DELETE FROM hr.email_notification WHERE recipient_id = ANY(%s) OR message_id IN ({messages})",
                         (people, runs))
            conn.execute("DELETE FROM hr.email_message WHERE run_id = ANY(%s) OR recipient_id = ANY(%s)", (runs, people))
            conn.execute("DELETE FROM hr.email_run WHERE run_id = ANY(%s)", (runs,))
            drop_people(conn, people, [unit] + ([1] if new_hospital else []))


def test_manual_run_requires_system_admin(isolated_db):
    conn = isolated_db
    person = employee(conn, department(conn, None))
    assert begin(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert begin(conn, sign_in(conn, person)) == {"status": 403, "error": "此功能限系統管理者使用。"}
    admin = make_admin(conn)
    manual = begin(conn, sign_in(conn, admin))
    scheduled = begin(conn)
    runs = conn.execute("SELECT run_id, trigger, triggered_by FROM hr.email_run WHERE run_id = ANY(%s) ORDER BY run_id",
                        ([int(manual["runId"]), int(scheduled["runId"])],)).fetchall()
    assert runs == [(int(manual["runId"]), "manual", admin), (int(scheduled["runId"]), "schedule", None)]
    for trigger, by in (("manual", None), ("schedule", admin)):
        with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
            conn.execute("INSERT INTO hr.email_run(trigger, triggered_by) VALUES (%s, %s)", (trigger, by))


def test_new_tables_require_server_entry_points(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    names = ["email_dispatch_begin", "email_dispatch_finish", "email_due_items"]
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner), p.proacl IS NOT NULL,
          coalesce((SELECT array_agg(a.grantee::regrole::text ORDER BY 1) FROM aclexplode(p.proacl) AS a
            WHERE a.grantee <> p.proowner), '{}'),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p LEFT JOIN pg_roles AS r ON r.rolname = ANY(%s)
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s)
        GROUP BY p.oid, p.proname, p.prosecdef, p.proowner, p.proacl ORDER BY p.proname
    """, (list(WEB_ROLES), names)).fetchall()
    entries = {"email_dispatch_begin", "email_dispatch_finish"}
    expected = [(name, name in entries, "hr", True, ["hr_web_pilot"] if pilot and name in entries else [],
                 ["hr_web_pilot"] if pilot and name in entries else []) for name in names]
    assert functions == expected
    tables = conn.execute("""
        SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c LEFT JOIN pg_roles AS r ON r.rolname = ANY(%s)
        WHERE c.relnamespace = 'hr'::regnamespace AND c.relkind = 'r'
          AND c.relname IN ('email_message', 'email_notification', 'email_run')
        GROUP BY c.relname, c.relrowsecurity, c.relowner ORDER BY c.relname
    """, (list(WEB_ROLES),)).fetchall()
    assert tables == [(name, True, "hr", []) for name in ("email_message", "email_notification", "email_run")]
