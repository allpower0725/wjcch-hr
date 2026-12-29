"""Exercise 全單位排班: what the sheet starts from, keeping changes, sending the whole unit and sending it again, what stops it,
the balances it sets aside, who is told, the order people are listed in and who may use it, with synthetic units in
wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import json
from threading import Barrier

import psycopg
import pytest

from test_admin_identity_switch import start, switch_request
from test_comp_leave import hours as comp_hours, opening
from test_employee_maintenance import WEB_ROLES, assign, department, employee, hospital, isolated_db, make_admin, sign_in
from test_home_attention import next_month, roster_request
from test_leave_requests import ask
from test_long_leave import approved
from test_my_attendance import at
from test_progress_notices import news, updates
from test_punch_corrections import Org
from test_punch_roster_check import check
from test_roster_annual_leave import hours, opened, plan_days, send as send_own
from test_shift_swaps import approve_route, connection, leave, plan as swap_plan, swap_submit

DAY_SHIFT = [(480, 720), (780, 1020)]


def text(month):
    return month.strftime("%Y-%m")


def cell(person, day, code=None, kind="work", times=None, note=None):
    """A changed cell as the sheet sends it; without a code the day is cleared."""
    if code is None:
        kind = None
    elif times is None:
        times = DAY_SHIFT if kind == "work" else []
    return {"employeeId": person, "date": day.isoformat(), "kind": kind, "code": code, "note": note,
            "starts": [a for a, _ in times or []], "ends": [b for _, b in times or []]}


def off(person, day, code="R"):
    return cell(person, day, code, "off")


def ask_sheet(conn, actor, action, unit, month, **fields):
    return roster_request(conn, actor, action, unitId=unit, month=text(month), **fields)


def sheet(conn, actor, unit, month):
    found = ask_sheet(conn, actor, "unitSheet", unit, month)
    assert "error" not in found, found
    return found


def person_of(found, person):
    return next(row for row in found["people"] if row["employeeId"] == person)


def codes(found, person):
    return {int(day["date"][-2:]): day["code"] for day in found["days"] if day["employeeId"] == person}


def send(conn, actor, unit, month, *changes, **fields):
    key = fields.pop("baseKey", None) or sheet(conn, actor, unit, month)["baseKey"]
    return ask_sheet(conn, actor, "unitSend", unit, month, baseKey=key, changes=list(changes), **fields)


def sent(conn, org, month, *changes):
    result = send(conn, org.head, org.unit, month, *changes)
    assert "caseId" in result, result
    return int(result["caseId"])


def approve(conn, org, case):
    for actor in (org.chief, org.executive):
        seen = roster_request(conn, actor, "reviewCase", caseId=case)
        assert "error" not in seen, seen
        extra = {"hospitalAction": "approve"} if seen["needsHospitalAction"] else {}
        done = roster_request(conn, actor, "approve", caseId=case, position=seen["position"], **extra)
        assert "error" not in done, done
    assert done["effective"] is True


def in_force(conn, person, day):
    found = check(conn, "hr.roster_effective_day(%s, %s)", person, day)
    return found and found["code"]


def messages(result):
    return [(problem["employeeId"], problem["date"], problem["kind"]) for problem in result["problems"]]


# --- What it starts from ----------------------------------------------------------------------------------------------

def test_each_person_starts_from_the_newest_they_have(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    day = month + timedelta(days=4)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [day], code="R", note="家中有事")
    found = sheet(conn, org.head, org.unit, month)
    # A draft nobody sent is not the head's to see.
    assert (person_of(found, org.staff)["source"], found["days"]) == ("none", [])
    assert "家中有事" not in json.dumps(found, ensure_ascii=False)
    assert "submissionId" in send_own(conn, org, org.staff, month)
    found = sheet(conn, org.head, org.unit, month)
    assert (person_of(found, org.staff)["source"], codes(found, org.staff)) == ("member", {5: "R"})
    assert person_of(found, org.other)["source"] == "none"

    # Sent by the head, both are in the unit's case; approved, in the roster in force.
    case = sent(conn, org, month, cell(org.other, day, "A"))
    found = sheet(conn, org.head, org.unit, month)
    assert {row["source"] for row in found["people"] if row["employeeId"] in (org.staff, org.other)} == {"case"}
    assert (found["version"]["caseId"], found["version"]["status"]) == (str(case), "submitted")
    assert found["version"]["waitingFor"] == org.name(org.chief)
    assert found["effective"] is False
    approve(conn, org, case)
    found = sheet(conn, org.head, org.unit, month)
    assert (person_of(found, org.other)["source"], codes(found, org.other)) == ("effective", {5: "A"})
    assert found["effective"] is True


def test_the_last_day_before_the_month_comes_along(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    following = (month + timedelta(days=32)).replace(day=1)
    last = following - timedelta(days=1)
    case = sent(conn, org, month, cell(org.staff, last, "E", times=[(960, 1440)]), cell(org.staff, last - timedelta(days=1), "A"))
    assert sheet(conn, org.head, org.unit, following)["before"] == []
    approve(conn, org, case)
    before = sheet(conn, org.head, org.unit, following)["before"]
    assert [(day["employeeId"], day["date"], day["code"]) for day in before] == [(org.staff, last.isoformat(), "E")]


def test_changes_are_kept_for_the_sender_only(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    opened(conn, org.staff, 3)
    before = hours(conn, org.staff)
    found = sheet(conn, org.head, org.unit, month)
    keys = {str(row["employeeId"]): row["key"] for row in found["people"]}
    changes = [off(org.staff, month, "AL"), cell(org.other, month, "A", times=[(480, 720), (780, 1080)])]
    save = lambda revision, value, actor=org.head: ask_sheet(conn, actor, "unitSave", org.unit, month, revision=revision,
                                                             changes=value, keys=keys)
    assert save(0, changes) == {"revision": 1}
    assert save(0, changes)["status"] == 409
    kept = sheet(conn, org.head, org.unit, month)
    assert (kept["plan"]["revision"], kept["plan"]["changes"]) == (1, changes)
    assert kept["baseKey"] == found["baseKey"]
    # It counts nowhere and nobody else sees it.
    assert hours(conn, org.staff) == before
    assert check(conn, "hr.roster_unit_view(%s, %s, %s)", org.other, org.unit, month)["days"] == []
    # What the person sends meanwhile is pointed out.
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="R")
    assert "submissionId" in send_own(conn, org, org.staff, month)
    kept = sheet(conn, org.head, org.unit, month)
    assert person_of(kept, org.staff)["notice"] == "updated"
    assert "notice" not in person_of(kept, org.other)
    # Nothing left to change removes it, and sending does too.
    assert save(1, []) == {"revision": 0}
    assert sheet(conn, org.head, org.unit, month)["plan"] is None
    assert save(0, changes) == {"revision": 1}
    sent(conn, org, month, *changes)
    assert sheet(conn, org.head, org.unit, month)["plan"] is None


def test_sending_does_not_remove_changes_saved_meanwhile(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    mine, theirs = off(org.staff, month), cell(org.other, month, "A")
    save = lambda revision, *changes: ask_sheet(conn, org.head, "unitSave", org.unit, month, revision=revision,
                                                changes=list(changes), keys={})
    # Read before anything was kept, sent after someone kept a change.
    assert save(0, theirs) == {"revision": 1}
    refused = send(conn, org.head, org.unit, month, mine, revision=0)
    assert (refused["status"], refused["stale"]) == (409, True)
    found = sheet(conn, org.head, org.unit, month)
    assert (found["plan"]["revision"], found["plan"]["changes"], found["version"]) == (1, [theirs], None)
    # Kept once more since.
    assert save(1, theirs, mine) == {"revision": 2}
    assert send(conn, org.head, org.unit, month, theirs, revision=1)["status"] == 409
    # Whoever may not send is told that, not what the sheet holds.
    assert send(conn, org.staff, org.unit, month, mine, baseKey=found["baseKey"], revision=0)["status"] == 403
    assert send(conn, org.head, org.unit, month, mine, revision="x")["status"] == 400
    # With what is kept now it goes out, and nothing stays behind.
    assert "caseId" in send(conn, org.head, org.unit, month, theirs, mine, revision=2)
    found = sheet(conn, org.head, org.unit, month)
    assert (found["plan"], codes(found, org.staff), codes(found, org.other)) == (None, {1: "R"}, {1: "A"})
    # Nothing kept is revision 0; a page from before the check names none.
    assert "caseId" in send(conn, org.head, org.unit, month, off(org.other, month), revision=0)
    assert save(0, mine) == {"revision": 1}
    assert "caseId" in send(conn, org.head, org.unit, month, cell(org.staff, month, "A"))


def test_whoever_sends_is_told_what_is_saved(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    state = lambda actor=org.head, when=month: roster_request(conn, actor, "state", unitId=org.unit, month=text(when))
    save = lambda revision, *changes: ask_sheet(conn, org.head, "unitSave", org.unit, month, revision=revision,
                                                changes=list(changes), keys={})
    changes = [off(org.staff, month), cell(org.staff, month + timedelta(days=1), "A"), cell(org.other, month, "A")]
    assert state()["unitPlan"] is None
    assert save(0, *changes) == {"revision": 1}
    kept = sheet(conn, org.head, org.unit, month)["plan"]
    found = state()["unitPlan"]
    assert found == {"people": 2, "days": 3, "savedAt": kept["updatedAt"], "savedBy": kept["updatedBy"]}
    # Nobody else hears of it, and no other month does.
    assert "unitPlan" not in state(org.staff) and "unitPlan" not in state(org.chief)
    assert state(when=(month + timedelta(days=32)).replace(day=1))["unitPlan"] is None
    # Whoever left the unit is no longer on the sheet.
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (org.staff,))
    assert (state()["unitPlan"]["people"], state()["unitPlan"]["days"]) == (1, 1)
    # Everything put back and saved, nothing is left to send.
    assert save(1) == {"revision": 0}
    assert state()["unitPlan"] is None


# --- Sending ----------------------------------------------------------------------------------------------------------

def test_sending_takes_over_what_people_handed_in(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="R")
    own = send_own(conn, org, org.staff, month)["submissionId"]
    assert "revision" in plan_days(conn, org.other, org.unit, org.other, month, [month], code="R")
    second = month + timedelta(days=1)
    case = sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, second, "D", times=[(480, 960)]))

    assert conn.execute("SELECT status FROM hr.roster_member_submission WHERE submission_id = %s", (own,)).fetchone() == ("replaced",)
    review = roster_request(conn, org.chief, "reviewMonth", unitId=org.unit, month=text(month), caseId=case)
    assert {(day["employeeId"], day["date"], day["code"]) for day in review["days"]} == {
        (org.staff, month.isoformat(), "A"), (org.other, second.isoformat(), "D")}
    # Nothing of theirs waits on the head any more, and the draft of the one who had not sent is gone.
    stage = roster_request(conn, org.head, "reviewMonth", unitId=org.unit, month=text(month))["stage"]
    assert (stage["canSubmit"], stage["status"]) == (False, "submitted")
    assert conn.execute("""
        SELECT count(*) FROM hr.roster_day AS d JOIN hr.roster_version AS v USING (version_id)
        WHERE v.department_id = %s AND v.status = 'draft'
    """, (org.unit,)).fetchone() == (0,)
    state = roster_request(conn, org.staff, "state", unitId=org.unit, month=text(month))["members"][str(org.staff)]
    assert (state["status"], state["canEdit"], state["canWithdraw"]) == ("submitted", False, False)
    # Someone with nothing planned is not part of it and can still send their own.
    assert "revision" in plan_days(conn, org.head, org.unit, org.head, month, [month], code="R")
    assert "submissionId" in send_own(conn, org, org.head, month)


def test_blanks_may_be_sent_but_not_an_empty_sheet(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    assert send(conn, org.head, org.unit, month) == {"status": 422, "error": "請先排定至少一筆班次或休假。"}
    sent(conn, org, month, cell(org.staff, month, "A"))


def test_sent_again_the_last_one_counts(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    first = sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, month, "A"))
    position = roster_request(conn, org.chief, "reviewCase", caseId=first)["position"]
    again = send(conn, org.head, org.unit, month, cell(org.staff, month, "A"))
    assert again == {"status": 409, "error": "內容和簽核中的班表相同，不需要重新送出。"}
    second = sent(conn, org, month, off(org.staff, month))
    refused = roster_request(conn, org.chief, "approve", caseId=first, position=position, hospitalAction="approve")
    assert refused == {"status": 409, "error": "這份班表已由新版取代，請改看最新的一份。"}
    old = roster_request(conn, org.head, "reviewCase", caseId=first)
    assert (old["status"], old["replaced"]) == ("withdrawn", True) and old["events"][-1]["action"] == "replace"
    waiting = [item["caseId"] for item in roster_request(conn, org.chief, "reviewInbox")["waiting"] if item["kind"] == "case"]
    assert waiting == [str(second)]
    assert conn.execute("""
        SELECT v.status, count(*) FROM hr.roster_version AS v WHERE department_id = %s AND month_start = %s GROUP BY 1 ORDER BY 1
    """, (org.unit, month)).fetchall() == [("submitted", 1), ("withdrawn", 1)]
    approve(conn, org, second)
    assert (in_force(conn, org.staff, month), in_force(conn, org.other, month)) == ("R", "A")


def test_a_roster_in_force_can_be_changed(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    approve(conn, org, sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, month, "A")))
    assert send(conn, org.head, org.unit, month)["error"] == "內容和已生效的班表相同，不需要送出。"
    case = sent(conn, org, month, off(org.staff, month))
    # The one in force counts until the new one is approved.
    assert in_force(conn, org.staff, month) == "A"
    review = roster_request(conn, org.chief, "reviewMonth", unitId=org.unit, month=text(month), caseId=case)
    [change] = review["changes"]
    assert (change["employeeId"], change["date"], change["before"]["code"], change["after"]["code"]) == (
        org.staff, month.isoformat(), "A", "R")
    approve(conn, org, case)
    assert (in_force(conn, org.staff, month), in_force(conn, org.other, month)) == ("R", "A")
    # Its changes stay to be seen afterwards.
    review = roster_request(conn, org.chief, "reviewMonth", unitId=org.unit, month=text(month), caseId=case)
    assert len(review["changes"]) == 1
    # Someone's whole month cannot be cleared: the roster in force would come back.
    result = send(conn, org.head, org.unit, month, cell(org.other, month))
    assert messages(result) == [(org.other, None, "empty")]


def test_a_returned_roster_goes_back_to_the_sheet(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    case = sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, month, "A"))
    position = roster_request(conn, org.chief, "reviewCase", caseId=case)["position"]
    assert "error" not in roster_request(conn, org.chief, "return", caseId=case, position=position, reason="人力不足")
    found = sheet(conn, org.head, org.unit, month)
    assert (codes(found, org.staff), person_of(found, org.staff)["source"]) == ({1: "A"}, "case")
    assert (found["version"]["status"], found["version"]["returned"]["reason"]) == ("returned", "人力不足")
    # People still see it, and need not send anything.
    state = roster_request(conn, org.staff, "state", unitId=org.unit, month=text(month))["members"][str(org.staff)]
    assert (state["status"], state["canEdit"]) == ("submitted", False)
    # One can be asked to change their own: they go on from what the unit's roster had for them.
    review = roster_request(conn, org.head, "reviewMonth", unitId=org.unit, month=text(month))
    theirs = next(row for row in review["people"] if row["employeeId"] == org.staff)
    assert "error" not in roster_request(conn, org.head, "returnMember", submissionId=theirs["returnSubmissionId"], reason="請改")
    found = sheet(conn, org.head, org.unit, month)
    assert (person_of(found, org.staff)["source"], person_of(found, org.staff)["returnReason"]) == ("none", "請改")
    assert "submissionId" in send_own(conn, org, org.staff, month)
    # Sent again as it was.
    approve(conn, org, sent(conn, org, month))
    assert (in_force(conn, org.staff, month), in_force(conn, org.other, month)) == ("A", "A")


def test_taken_back_it_can_be_sent_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    case = sent(conn, org, month, cell(org.staff, month, "A"))
    assert "error" not in roster_request(conn, org.head, "withdraw", caseId=case)
    found = sheet(conn, org.head, org.unit, month)
    assert (found["version"]["status"], codes(found, org.staff)) == ("withdrawn", {1: "A"})
    approve(conn, org, sent(conn, org, month))
    assert in_force(conn, org.staff, month) == "A"


def test_the_sheet_must_be_the_one_opened(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    key = sheet(conn, org.head, org.unit, month)["baseKey"]
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="R")
    assert "submissionId" in send_own(conn, org, org.staff, month)
    refused = send(conn, org.head, org.unit, month, cell(org.other, month, "A"), baseKey=key)
    assert (refused["status"], refused["stale"]) == (409, True)
    sent(conn, org, month, cell(org.other, month, "A"))


def test_people_who_send_later_are_added(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    first = sent(conn, org, month, cell(org.other, month, "A"))
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="R")
    assert "submissionId" in send_own(conn, org, org.staff, month)
    stage = roster_request(conn, org.head, "reviewMonth", unitId=org.unit, month=text(month))["stage"]
    assert stage["canSubmit"] and stage["replaces"]
    # 主管簽核 sends the whole unit as well, without waiting for the case before.
    result = roster_request(conn, org.head, "aggregate", scope="unit", unitId=org.unit, month=text(month), batchKey=stage["batchKey"])
    assert int(result["caseId"]) > first
    approve(conn, org, int(result["caseId"]))
    assert (in_force(conn, org.staff, month), in_force(conn, org.other, month)) == ("R", "A")


# --- What stops it ----------------------------------------------------------------------------------------------------

def test_shifts_may_not_overlap(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    late = cell(org.staff, month, "E", times=[(960, 1740)])
    early = cell(org.staff, month + timedelta(days=1), "N", times=[(0, 480)])
    result = send(conn, org.head, org.unit, month, late, early)
    assert {(person, kind) for person, _, kind in messages(result)} == {(org.staff, "overlap")}
    assert result["problems"][0]["name"] == org.name(org.staff)
    # Nothing was written.
    assert conn.execute("SELECT count(*) FROM hr.roster_version WHERE department_id = %s", (org.unit,)).fetchone() == (0,)


def test_long_leave_and_leave_asked_for_keep_their_days(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    away, asked, free = month + timedelta(days=9), month + timedelta(days=3), month + timedelta(days=5)
    approve(conn, org, sent(conn, org, month, *(cell(org.staff, day, "A") for day in (asked, free))))
    assert "caseId" in ask(conn, org.staff, at(asked, 8), at(asked, 12))
    approved(conn, org, org.other, away, away + timedelta(days=5))
    found = sheet(conn, org.head, org.unit, month)
    assert found["leaveDays"] == [{"employeeId": org.staff, "date": asked.isoformat()}]
    assert [leave_["employeeId"] for leave_ in found["longLeaves"]] == [org.other]
    result = send(conn, org.head, org.unit, month, off(org.staff, asked), off(org.staff, free), cell(org.other, away, "A"))
    assert messages(result) == [(org.staff, asked.isoformat(), "leave"), (org.other, away.isoformat(), "longLeave")]
    # Other days of the same person can change.
    sent(conn, org, month, off(org.staff, free))


def test_leave_asked_for_while_it_was_approved(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    approve(conn, org, sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, month, "A")))
    case = sent(conn, org, month, off(org.staff, month))
    assert "caseId" in ask(conn, org.staff, at(month, 8), at(month, 12))
    position = roster_request(conn, org.chief, "reviewCase", caseId=case)["position"]
    refused = roster_request(conn, org.chief, "approve", caseId=case, position=position, hospitalAction="approve")
    assert refused["status"] == 422 and "請退回後調整" in refused["error"]


def test_balances(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    second, third = month + timedelta(days=1), month + timedelta(days=2)
    result = send(conn, org.head, org.unit, month, off(org.staff, month, "AL"))
    assert [problem["message"] for problem in result["problems"]] == ["尚未設定特休起始餘額，請洽人事"]
    opened(conn, org.staff, 1)
    opening(conn, org.other, 480)
    result = send(conn, org.head, org.unit, month, *(off(org.staff, day, "AL") for day in (month, second)),
                  *(off(org.other, day, "CL") for day in (month, second)))
    assert {(problem["employeeId"], problem["message"]) for problem in result["problems"]} == {
        (org.staff, "特休餘額不足 8 小時"), (org.other, "補休餘額不足 8 小時")}

    case = sent(conn, org, month, off(org.staff, month, "AL"), off(org.other, month, "CL"))
    assert hours(conn, org.staff) == (8, 0, 8, 0)
    assert comp_hours(conn, org.other) == (8, 0, 8, 0)
    # The sheet takes off what it shows, so it starts from the balance without this month's days.
    found = sheet(conn, org.head, org.unit, month)
    assert person_of(found, org.staff)["annualLeave"] == {"set": True, "openMinutes": 480}
    assert person_of(found, org.other)["compLeave"] == {"set": True, "openMinutes": 480}
    approve(conn, org, case)
    assert hours(conn, org.staff) == (0, 0, 0, 0)
    assert person_of(sheet(conn, org.head, org.unit, month), org.staff)["annualLeave"]["openMinutes"] == 480

    # Moving the day needs no more; another one does.
    result = send(conn, org.head, org.unit, month, off(org.staff, second, "AL"))
    assert messages(result) == [(org.staff, None, "balance")]
    moved = sent(conn, org, month, cell(org.staff, month, "A"), off(org.staff, second, "AL"))
    approve(conn, org, moved)
    assert hours(conn, org.staff) == (0, 0, 0, 0)
    # Given up, it comes back when the change takes effect.
    case = sent(conn, org, month, cell(org.staff, second, "A"))
    assert hours(conn, org.staff)[0] == 0
    approve(conn, org, case)
    assert hours(conn, org.staff) == (8, 0, 0, 8)
    # Added to a roster in force it is set aside while it is approved, and while it is back with the sender.
    case = sent(conn, org, month, off(org.staff, third, "AL"))
    assert hours(conn, org.staff) == (8, 0, 8, 0)
    position = roster_request(conn, org.chief, "reviewCase", caseId=case)["position"]
    assert "error" not in roster_request(conn, org.chief, "return", caseId=case, position=position, reason="請核對")
    assert hours(conn, org.staff) == (8, 0, 8, 0)



def reviewed(conn, actor, unit, month, case=None):
    found = ask_sheet(conn, actor, "reviewMonth", unit, month, **({"caseId": str(case)} if case else {}))
    assert "error" not in found, found
    return found


def balances(found):
    return {row["employeeId"]: (row["annualLeave"], row["compLeave"]) for row in found["people"]}


def test_a_review_counts_as_the_sheet_does(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    second, third = month + timedelta(days=1), month + timedelta(days=2)
    opened(conn, org.staff, 3)
    opening(conn, org.other, 960)

    def same(case=None, actors=(org.chief, org.executive)):
        """Whoever opens the roster sees the balances the sender's sheet starts from."""
        seen = balances(sheet(conn, org.head, org.unit, month))
        assert (seen[org.staff][0]["openMinutes"], seen[org.other][1]["openMinutes"]) == (1440, 960)
        for actor in actors if case else (org.head,):
            review = balances(reviewed(conn, actor, org.unit, month, case))
            assert review == {person: seen[person] for person in review} and {org.staff, org.other} <= set(review)

    # Nothing set reads as not set, and a draft nobody sent has its day given back.
    same()
    assert balances(reviewed(conn, org.head, org.unit, month))[org.other][0] == {"set": False}
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month])
    same()
    assert "submissionId" in send_own(conn, org, org.staff, month)
    same()
    first = sent(conn, org, month, off(org.other, month, "CL"))
    assert hours(conn, org.staff)[2] == comp_hours(conn, org.other)[2] == 8
    same(first, [org.chief])
    approve(conn, org, first)
    same(first)

    # Sent again on a roster in force, sent back, and an older case after it: the days are given back once each.
    again = sent(conn, org, month, off(org.staff, second, "AL"), off(org.other, second, "CL"))
    same(again, [org.chief])
    position = roster_request(conn, org.chief, "reviewCase", caseId=again)["position"]
    assert "error" not in roster_request(conn, org.chief, "return", caseId=again, position=position, reason="請核對")
    same()
    last = sent(conn, org, month, off(org.staff, third, "AL"), cell(org.other, month, "A"))
    approve(conn, org, last)
    same(last)
    same(first)


def test_a_review_has_the_day_before_the_month(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    following = (month + timedelta(days=32)).replace(day=1)
    last = following - timedelta(days=1)
    approve(conn, org, sent(conn, org, month, cell(org.staff, last, "E", times=[(960, 1440)]), cell(org.staff, last - timedelta(days=1), "A")))
    case = sent(conn, org, following, cell(org.staff, following, "A"))
    before = reviewed(conn, org.chief, org.unit, following, case)["before"]
    assert [(day["employeeId"], day["date"], day["code"]) for day in before] == [(org.staff, last.isoformat(), "E")]
    assert before == sheet(conn, org.head, org.unit, following)["before"]


# --- Times ------------------------------------------------------------------------------------------------------------

def test_times_of_a_shift_can_be_adjusted(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    second, third = month + timedelta(days=1), month + timedelta(days=2)
    longer = [(480, 720), (780, 1080)]
    approve(conn, org, sent(conn, org, month, cell(org.staff, month, "A", times=longer, note="支援門診"),
                            cell(org.staff, second, "A"), cell(org.staff, third, "E", times=[(960, 1500)])))

    def stored(day):
        return conn.execute("""
            SELECT d.shift_type_version_id IS NOT NULL, d.note, array(
              SELECT to_char(s.starts_at AT TIME ZONE 'Asia/Taipei', 'DD HH24:MI') || to_char(s.ends_at AT TIME ZONE 'Asia/Taipei', '-DD HH24:MI')
              FROM hr.roster_day_segments(d) AS s ORDER BY s.starts_at)
            FROM hr.roster_day AS d JOIN hr.roster_version AS v USING (version_id)
            WHERE v.status = 'effective' AND d.employee_id = %s AND d.work_date = %s
        """, (org.staff, day)).fetchone()

    assert stored(month) == (False, "支援門診", ["01 08:00-01 12:00", "01 13:00-01 18:00"])
    # The unit's own times stay the preset's.
    assert stored(second) == (True, None, ["02 08:00-02 12:00", "02 13:00-02 17:00"])
    # Past midnight.
    assert stored(third) == (False, None, ["03 16:00-04 01:00"])
    days = [day for day in sheet(conn, org.head, org.unit, month)["days"] if day["date"] == month.isoformat()]
    assert (days[0]["code"], days[0]["note"]) == ("A", "支援門診")


def test_what_is_sent_is_checked(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    stranger = org.chief
    for wrong in (cell(stranger, month, "A"), cell(org.staff, month - timedelta(days=1), "A"),
                  cell(org.staff, month, "A", times=[(600, 480)]), cell(org.staff, month, "A", times=[(480, 720), (700, 900)]),
                  cell(org.staff, month, "A", times=[]), cell(org.staff, month, "A", times=[(480, 2880)]),
                  cell(org.staff, month, "R", "off", times=[(480, 720)]), cell(org.staff, month, "A", note="字" * 101),
                  {**cell(org.staff, month, "A"), "starts": "480"}, {**cell(org.staff, month, "A"), "kind": "nap"}):
        for action, fields in (("unitSend", {"baseKey": "x"}), ("unitSave", {"revision": 0, "keys": {}})):
            result = ask_sheet(conn, org.head, action, org.unit, month, changes=[wrong], **fields)
            assert result["status"] in (400, 422), (action, wrong, result)
    twice = [cell(org.staff, month, "A"), off(org.staff, month)]
    assert ask_sheet(conn, org.head, "unitSend", org.unit, month, changes=twice, baseKey="x")["status"] == 422
    result = send(conn, org.head, org.unit, month, cell(org.staff, month, "ZZ"))
    assert messages(result) == [(org.staff, month.isoformat(), "shift")]


# --- 預約休, order, people --------------------------------------------------------------------------------------------

def test_requested_day_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    given, taken = month + timedelta(days=9), month + timedelta(days=10)
    assert "revision" in plan_days(conn, org.other, org.unit, org.other, month, [given], code="RQ")
    assert "submissionId" in send_own(conn, org, org.other, month)
    approve(conn, org, sent(conn, org, month, cell(org.staff, given, "A"), cell(org.other, taken, "A"), off(org.staff, taken)))
    assert in_force(conn, org.other, given) == "RQ"
    assert swap_plan(conn, org.staff, given, org.other, taken)["changes"][0]["after"]["code"] == "R"
    case = swap_submit(conn, org.staff, given, org.other, taken, reason="家中有事")["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    assert (in_force(conn, org.staff, given), in_force(conn, org.other, given)) == ("R", "A")


def test_the_order_is_used_everywhere(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    order = [org.other, org.head, org.staff]
    assert ask_sheet(conn, org.staff, "unitOrder", org.unit, month, employeeIds=order)["status"] == 403
    assert ask_sheet(conn, org.head, "unitOrder", org.unit, month, employeeIds=[org.chief])["status"] == 409
    assert ask_sheet(conn, org.head, "unitOrder", org.unit, month, employeeIds=[org.staff, org.staff])["status"] == 409
    assert ask_sheet(conn, org.head, "unitOrder", org.unit, month, employeeIds=order) == {"saved": True}
    listed = lambda people: [row["employeeId"] for row in people if row["employeeId"] in order]
    assert listed(sheet(conn, org.head, org.unit, month)["people"]) == order
    assert listed(check(conn, "hr.roster_unit_view(%s, %s, %s)", org.staff, org.unit, month)["people"]) == order
    assert listed(roster_request(conn, org.head, "reviewMonth", unitId=org.unit, month=text(month))["people"]) == order
    assert roster_request(conn, org.head, "state", unitId=org.unit, month=text(month))["order"] == order
    # Someone new comes after them.
    new = org.ward.person()
    everyone = [row["employeeId"] for row in sheet(conn, org.head, org.unit, month)["people"]]
    assert everyone[:3] == order and new in everyone[3:]


def test_only_whoever_sends_the_unit(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    for actor in (org.staff, org.chief, org.executive, make_admin(conn)):
        for action, fields in (("unitSheet", {}), ("unitSave", {"revision": 0, "changes": [], "keys": {}}),
                               ("unitSend", {"baseKey": "x", "changes": []}), ("unitOrder", {"employeeIds": [org.staff]})):
            assert ask_sheet(conn, actor, action, org.unit, month, **fields)["status"] == 403, action
    assert roster_request(conn, org.head, "state", unitId=org.unit, month=text(month))["canArrange"] is True
    assert roster_request(conn, org.staff, "state", unitId=org.unit, month=text(month))["canArrange"] is False
    for role in WEB_ROLES:
        if conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
            assert conn.execute("""
                SELECT has_table_privilege(%s, 'hr.roster_unit_plan', 'SELECT'), has_table_privilege(%s, 'hr.roster_unit_order', 'SELECT'),
                  has_function_privilege(%s, 'hr.roster_unit_sheet(integer, integer, date)', 'EXECUTE')
            """, (role,) * 3).fetchone() == (False,) * 3
    assert conn.execute("""
        SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('hr.roster_unit_plan'::regclass, 'hr.roster_unit_order'::regclass)
    """).fetchone() == (True,)


def test_a_switched_administrator_is_recorded(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    login = sign_in(conn, make_admin(conn))
    token, key = start(conn, login, org.head)
    as_head = lambda action, **fields: switch_request(conn, login, token, action, unitId=org.unit, month=text(month), **fields)
    found = as_head("unitSheet")
    assert "error" not in found, found
    changes = [cell(org.staff, month, "A")]
    assert as_head("unitSave", revision=0, changes=changes, keys={})["status"] in (400, 409)
    assert as_head("unitSave", switchId=key, revision=0, changes=changes, keys={}) == {"revision": 1}
    assert as_head("unitOrder", switchId=key, employeeIds=[org.staff]) == {"saved": True}
    assert "caseId" in as_head("unitSend", switchId=key, changes=changes, baseKey=found["baseKey"])
    assert conn.execute("""
        SELECT action, month_start FROM hr.admin_identity_switch_action WHERE switch_id = %s ORDER BY action_id
    """, (key,)).fetchall() == [("unitSave", month), ("unitOrder", month), ("unitSend", month)]


# --- Who is told ------------------------------------------------------------------------------------------------------

def test_only_people_whose_days_changed_are_told(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    second = month + timedelta(days=1)
    approve(conn, org, sent(conn, org, month, cell(org.staff, month, "A"), cell(org.other, month, "A")))
    conn.execute("DELETE FROM hr.email_notification")
    logins = {person: sign_in(conn, person) for person in (org.staff, org.other)}
    for login in logins.values():
        conn.execute("SELECT hr.my_attention_seen(%s, 'roster', clock_timestamp())", (login,))
    told = lambda person: [item["state"] for item in updates(conn, person, "roster")]
    assert (told(org.staff), told(org.other)) == ([], [])
    case = sent(conn, org, month, off(org.staff, month))
    assert (told(org.staff), told(org.other)) == (["sent"], [])
    approve(conn, org, case)
    assert (told(org.staff), told(org.other)) == (["effective"], [])
    assert {row[1] for row in news(conn, org.staff, org.other)} <= {org.staff}
    # Changed and changed back before it was approved: the last one says nothing new about what is in force.
    sent(conn, org, month, cell(org.other, second, "A"))
    assert told(org.other) == ["sent"]
    sent(conn, org, month, cell(org.other, second), off(org.staff, second))
    assert told(org.other) == ["sent"]


# --- At the same time -------------------------------------------------------------------------------------------------

def test_approving_the_old_one_while_the_new_one_is_sent(isolated_db):
    conn = isolated_db
    month = next_month()
    made_hospital = conn.execute("SELECT count(*) FROM hr.department WHERE department_id = 1").fetchone() == (0,)
    top = department(conn, hospital(conn))
    unit = department(conn, top)
    chief, head, staff = employee(conn, top), employee(conn, unit), employee(conn, unit)
    assign(conn, top, chief)
    assign(conn, unit, head)
    case = int(send(conn, head, unit, month, cell(staff, month, "A"))["caseId"])
    position = roster_request(conn, chief, "reviewCase", caseId=case)["position"]
    key = sheet(conn, head, unit, month)["baseKey"]
    conn.commit()
    barrier = Barrier(2, timeout=10)

    def run(work):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = work(worker)
            worker.commit()
            return result

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            approval, sending = pool.map(run, [
                lambda worker: roster_request(worker, chief, "approve", caseId=case, position=position, hospitalAction="notify"),
                lambda worker: ask_sheet(worker, head, "unitSend", unit, month, baseKey=key, changes=[off(staff, month)])])
        # Whichever came first, the other is told; never do both count.
        assert (approval.get("effective"), "caseId" in sending) in ((True, False), (None, True)), (approval, sending)
        statuses = conn.execute("""
            SELECT array_agg(status::text ORDER BY version_no) FROM hr.roster_version
            WHERE department_id = %s AND month_start = %s AND status <> 'draft'
        """, (unit, month)).fetchone()[0]
        assert statuses == (["withdrawn", "submitted"] if "caseId" in sending else ["effective"])
    finally:
        conn.rollback()
        values = {"units": [unit, top], "people": [chief, head, staff]}
        versions = "SELECT version_id FROM hr.roster_version WHERE department_id = ANY(%(units)s)"
        cases = f"SELECT case_id FROM hr.roster_approval_case WHERE version_id IN ({versions})"
        own = "SELECT submission_id FROM hr.roster_member_submission WHERE department_id = ANY(%(units)s)"
        with conn.transaction():
            for rows in (
                f"roster_approval_event WHERE case_id IN ({cases})",
                f"roster_approval_step WHERE case_id IN ({cases})",
                f"roster_approval_case_member WHERE case_id IN ({cases})",
                f"roster_approval_case WHERE version_id IN ({versions})",
                f"roster_member_submission_event WHERE submission_id IN ({own})",
                "roster_member_submission WHERE department_id = ANY(%(units)s)",
                f"roster_day WHERE version_id IN ({versions})",
                "roster_version WHERE department_id = ANY(%(units)s)",
                "department_manager WHERE employee_id = ANY(%(people)s)",
                "employee_change_event WHERE employee_id = ANY(%(people)s)",
                "employee WHERE employee_id = ANY(%(people)s)",
                "department WHERE department_id = %(unit)s",
                "department WHERE department_id = %(top)s",
            ):
                conn.execute(f"DELETE FROM hr.{rows}", {**values, "unit": unit, "top": top})
            if made_hospital:
                conn.execute("DELETE FROM hr.department WHERE department_id = 1")
