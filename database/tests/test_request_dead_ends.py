"""Requests that came back or stand still always leave the applicant a way on, and no 調班, 代班 or roster puts a shift on
leave or overtime (20270106090000), with synthetic units in wjcch_db_test."""

from datetime import timedelta

import pytest
from psycopg.types.json import Jsonb

import test_overtime as extra
import test_profile_changes as profile
from test_employee_maintenance import isolated_db  # noqa: F401
from test_home_attention import count, items
from test_leave_cancellation import cancel, case_of
from test_leave_requests import approve_all, ask, leave
from test_my_attendance import at, attendance, by_date
from test_own_day_swaps import move
from test_punch_corrections import Org, decide, open_case, review, stamp, state, view
from test_shift_swaps import case_events, covers, month_of, next_month, plan, swap_submit, today

DAY = timedelta(days=1)
done = {"status": 409, "error": "案件已處理，請重新載入。"}


def clock(conn, moment):
    """From here on every function of hr takes this moment for now; rolled back with the test."""
    if conn.execute("SELECT to_regprocedure('hr.test_now()')").fetchone()[0] is None:
        conn.execute("CREATE FUNCTION hr.test_now() RETURNS timestamptz LANGUAGE sql STABLE AS "
                     "$$ SELECT statement_timestamp() + current_setting('test.ahead')::interval $$")
        for (source,) in conn.execute("""
            SELECT pg_get_functiondef(p.oid) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
            WHERE n.nspname = 'hr' AND p.prokind = 'f' AND p.proname <> 'test_now' AND p.prosrc ~ 'statement_timestamp'
        """).fetchall():
            conn.execute(source.replace("statement_timestamp()", "hr.test_now()"))
    conn.execute("SELECT set_config('test.ahead', (%s - statement_timestamp())::text, true)", (moment,))


def drop(conn, person, case, action="leaveWithdraw"):
    return leave(conn, person, action, caseId=str(case), returned=True)


def finish(conn, org, case, first=1):
    """Both managers approve; what the last one is told."""
    assert "error" not in decide(conn, org.head, case, "approve", first)
    return decide(conn, org.chief, case, "approve", first + 1, hospital_action="notify")


def left(conn, person):
    """The requests that wait for this person, without the news of what others did."""
    return [item["caseId"] for item in items(conn, person, "leave") if item.get("kind") != "update"]


def away(conn, org, person):
    """A leave over a shift, a day off and a shift; returns the case and the day off."""
    first = next_month(10)
    org.ward.day_shift(person, first)
    org.ward.preset(person, first + DAY, "OFF")
    org.ward.day_shift(person, first + 2 * DAY)
    return ask(conn, person, at(first, 8), at(first + 2 * DAY, 17))["caseId"], first + DAY


# --- 取消申請 ----------------------------------------------------------------------------------------------------------

def test_a_returned_request_is_dropped_for_good(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + 3 * DAY
    org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(day, 8), at(day, 17))["caseId"]
    # A request still being decided is not dropped by a button pressed on an old page.
    assert drop(conn, org.staff, case) == done
    review(conn, org.head, int(case), "return", 1, "請改期")
    assert (case_of(conn, org.staff, case)["canDrop"], count(conn, org.staff, "leave")) == (True, 1)
    assert leave(conn, org.other, "leaveWithdraw", caseId=case, returned=True)["status"] == 404
    # Nor is a returned one taken for a withdrawal.
    assert leave(conn, org.staff, "leaveWithdraw", caseId=case) == done

    assert drop(conn, org.staff, case) == {"caseId": case, "effective": False}
    assert state(conn, int(case)) == ("dropped", True)
    assert case_events(conn, int(case))[-1] == (None, org.staff, "cancel", None)
    seen = case_of(conn, org.staff, case)
    assert (seen["status"], seen["canDrop"], seen["canResubmit"], seen["canWithdraw"]) == ("dropped", False, False, False)
    assert items(conn, org.staff, "leave") == []
    assert [row["status"] for row in month_of(conn, org.staff, day)["applications"]] == ["dropped"]
    assert drop(conn, org.staff, case) == done
    refused = ask(conn, org.staff, at(day, 8), at(day, 17), previousCaseId=case)
    assert refused == {"status": 422, "error": "找不到可重新送出的退回案件。"}
    # The time is free again.
    assert "caseId" in ask(conn, org.staff, at(day, 8), at(day, 17))


def test_one_sent_again_is_not_dropped(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + 3 * DAY
    org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(day, 8), at(day, 17))["caseId"]
    review(conn, org.head, int(case), "return", 1, "請改期")
    assert "caseId" in ask(conn, org.staff, at(day, 8), at(day, 17), previousCaseId=case)
    assert case_of(conn, org.staff, case)["canDrop"] is False
    assert drop(conn, org.staff, case) == done


def test_every_kind_can_be_dropped(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + 3 * DAY
    org.ward.day_shift(org.staff, day)

    fix = open_case(conn, org.staff)
    review(conn, org.head, fix, "return", 1, "請補充")
    assert conn.execute("SELECT hr.punch_correction_request(%s, %s, NULL)", (org.staff, Jsonb(
        {"action": "correctionWithdraw", "caseId": str(fix), "returned": True}))).fetchone()[0]["caseId"] == str(fix)
    more = extra.submit(conn, org.staff, at(day, 18), at(day, 20))["caseId"]
    review(conn, org.head, int(more), "return", 1, "請補充")
    assert extra.ask(conn, org.staff, "overtimeWithdraw", caseId=more, returned=True)["caseId"] == more
    assert (state(conn, fix)[0], state(conn, int(more))[0]) == ("dropped", "dropped")
    assert items(conn, org.staff, "overtime") == []

    whole = ask(conn, org.staff, at(day, 8), at(day, 17))["caseId"]
    approve_all(conn, org, whole)
    back = cancel(conn, org.staff, whole)["caseId"]
    review(conn, org.head, int(back), "return", 1, "請補充")
    assert drop(conn, org.staff, back)["caseId"] == back
    # The leave itself stays, and can be given back anew.
    assert state(conn, int(whole))[0] == "approved" and case_of(conn, org.staff, whole)["canCancel"] is True


# --- Sent again late --------------------------------------------------------------------------------------------------

def test_leave_returned_late_can_be_sent_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() - 5 * DAY
    for date in (day - DAY, day):
        org.ward.day_shift(org.staff, date)
    case = ask(conn, org.staff, at(day, 8), at(day, 17), kind="sick", lateReason="急診")["caseId"]
    now = at(today(), 12)
    clock(conn, now + 5 * DAY)
    review(conn, org.head, int(case), "return", 1, "請附說明")
    clock(conn, now + 6 * DAY)
    assert case_of(conn, org.staff, case)["canResubmit"] is True and count(conn, org.staff, "leave") == 1
    month = day.strftime("%Y-%m")
    offered = [row["date"] for row in leave(conn, org.staff, "leaves", month=month, previousCaseId=case)["leaveDays"]]
    assert str(day) in offered and str(day - DAY) not in offered
    assert str(day) not in [row["date"] for row in leave(conn, org.staff, "leaves", month=month)["leaveDays"]]
    late = {"kind": "sick", "lateReason": "急診"}
    too_early = {"status": 422, "error": "只能補申請 7 天內的請假。"}
    assert ask(conn, org.staff, at(day, 8), at(day, 17), **late) == too_early
    assert ask(conn, org.staff, at(day - DAY, 8), at(day, 17), previousCaseId=case, **late) == too_early
    again = ask(conn, org.staff, at(day, 8), at(day, 17), previousCaseId=case, **late)["caseId"]

    review(conn, org.head, int(again), "return", 1, "請附證明")
    clock(conn, now + 37 * DAY)
    seen = case_of(conn, org.staff, again)
    assert (seen["canResubmit"], seen["canDrop"], count(conn, org.staff, "leave")) == (False, True, 0)
    assert "error" in ask(conn, org.staff, at(day, 8), at(day, 17), previousCaseId=again, **late)
    assert drop(conn, org.staff, again)["caseId"] == again


def test_long_leave_and_giving_leave_back_late(isolated_db):
    conn = isolated_db
    org = Org(conn)
    now, first = at(today(), 12), today() + DAY
    long = {"type": "maternity", "byDay": True, "firstDate": str(first), "lastDate": str(first + 60 * DAY)}
    case = leave(conn, org.staff, "leaveSubmit", **long)["caseId"]
    day = today() - 6 * DAY
    org.ward.day_shift(org.other, day)
    taken = ask(conn, org.other, at(day, 8), at(day, 17), lateReason="急事")["caseId"]
    approve_all(conn, org, taken)
    back = cancel(conn, org.other, taken)["caseId"]

    clock(conn, now + 12 * DAY)
    review(conn, org.head, int(case), "return", 1, "請修正結束日")
    review(conn, org.head, int(back), "return", 1, "請補充")
    assert leave(conn, org.staff, "leaveSubmit", lateReason="退回", **long)["error"] == "只能補申請 7 天內的請假。"
    assert "caseId" in leave(conn, org.staff, "leaveSubmit", lateReason="退回", previousCaseId=case, **long)

    assert left(conn, org.other) == [back] and case_of(conn, org.other, back)["canResubmit"] is True
    assert cancel(conn, org.other, taken)["status"] == 422
    assert cancel(conn, org.other, taken, action="leaveQuote", previousCaseId=back)["problem"] is None
    assert "caseId" in cancel(conn, org.other, taken, previousCaseId=back)
    assert cancel(conn, org.other, taken, previousCaseId=back)["status"] == 409


def test_a_returned_swap_whose_day_is_past_is_only_dropped(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, other = today() + 2 * DAY, today() + 4 * DAY
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.staff, other, "OFF")
    case = move(conn, org.staff, day, other)["caseId"]
    review(conn, org.head, int(case), "return", 1, "請改天")
    clock(conn, at(day, 12))
    seen = case_of(conn, org.staff, case)
    assert (seen["canResubmit"], seen["canDrop"], left(conn, org.staff)) == (True, True, [case])
    clock(conn, at(day + DAY, 1))
    seen = case_of(conn, org.staff, case)
    assert (seen["canResubmit"], seen["canDrop"], left(conn, org.staff)) == (False, True, [])
    assert drop(conn, org.staff, case)["caseId"] == case
    assert items(conn, org.staff, "leave") == []


def test_a_colleague_who_declines_sends_it_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    third = org.ward.person()
    days = [today() + 3 * DAY, today() + 4 * DAY]
    for day in days:
        org.ward.day_shift(org.staff, day)
        for person in (org.other, third):
            org.ward.preset(person, day, "OFF")
    period = (at(days[0], 8), at(days[1], 17))
    case = ask(conn, org.staff, *period, substitutes=covers((days[0], org.other), (days[1], third)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    leave(conn, third, "swapDecline", caseId=case, reason="那天有事")
    [item] = items(conn, org.staff, "leave")
    assert (item["caseId"], item["reason"], item["declined"]) == (case, "那天有事", True)
    assert case_of(conn, org.staff, case)["canResubmit"] is True

    # Sent again to someone else, everyone asked answers anew.
    again = ask(conn, org.staff, *period, substitutes=covers((days[0], org.other)), previousCaseId=case)["caseId"]
    assert [row["caseId"] for row in month_of(conn, org.other, days[0])["confirmations"]] == [again]
    assert month_of(conn, third, days[0])["confirmations"] == []


# --- Nobody left to decide --------------------------------------------------------------------------------------------

def test_a_stalled_case_can_be_withdrawn(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + 3 * DAY
    org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(day, 8), at(day, 17))["caseId"]
    assert decide(conn, org.head, case, "approve", 1)["effective"] is False
    assert case_of(conn, org.staff, case)["canWithdraw"] is False
    assert leave(conn, org.staff, "leaveWithdraw", caseId=case)["error"] == "案件已有簽核動作，無法取回。"
    conn.execute("UPDATE hr.department_manager SET end_date = current_date - 1 WHERE employee_id = %s", (org.chief,))
    seen = case_of(conn, org.staff, case)
    assert (seen["canWithdraw"], seen["blockReason"]) == (True, "簽核人已失效，請取回後重新送出。")
    assert view(conn, org.head, int(case))["blockReason"] == "簽核人已失效，請申請人取回後重新送出。"
    assert leave(conn, org.staff, "leaveWithdraw", caseId=case)["caseId"] == case
    assert state(conn, int(case))[0] == "withdrawn"


# --- No shift on leave or overtime ------------------------------------------------------------------------------------

def test_no_swap_or_cover_inside_a_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    _, day = away(conn, org, org.other)
    other = day + 4 * DAY
    ward.day_shift(org.staff, day)
    ward.preset(org.staff, other, "OFF")
    ward.day_shift(org.other, other)
    ward.preset(org.other, other + DAY, "OFF")
    # The colleague is away on the day, though off on the roster.
    assert swap_submit(conn, org.staff, day, org.other, other)["error"] == "換到的班在對象的請假期間內，不能調班。"
    assert swap_submit(conn, org.other, other, org.staff, day)["error"] == "換到的班在你的請假期間內，不能調班。"
    quote = leave(conn, org.staff, "leaveQuote", startsAt=stamp(at(day, 8)), endsAt=stamp(at(day, 17)))
    assert org.other not in [person["employeeId"] for person in quote["shifts"][0]["candidates"]]
    asked = ask(conn, org.staff, at(day, 8), at(day, 17), substitutes=covers((day, org.other)))
    assert asked["error"].endswith("代班人這段時間已有請假申請，不能代班。")


def test_no_leave_across_a_day_a_pending_change_fills(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    first = next_month(10)
    for date in (first, first + 2 * DAY, first + 5 * DAY):
        ward.day_shift(org.staff, date)
    ward.preset(org.staff, first + DAY, "OFF")
    pending = move(conn, org.staff, first + 5 * DAY, first + DAY)["caseId"]
    refused = {"status": 409, "error": "這段期間已有處理中的調班或代班申請。"}
    assert ask(conn, org.staff, at(first, 8), at(first + 2 * DAY, 17)) == refused
    # A leave beside it is free to go.
    assert "caseId" in ask(conn, org.staff, at(first, 8), at(first, 17))
    leave(conn, org.staff, "leaveWithdraw", caseId=pending)
    assert "caseId" in ask(conn, org.staff, at(first + 2 * DAY, 8), at(first + 2 * DAY, 17))


@pytest.mark.parametrize("status", ["submitted", "approved"])
def test_no_swap_or_cover_over_overtime(isolated_db, status):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(14)
    ward.day_shift(org.staff, day)
    ward.preset(org.staff, other, "OFF")
    ward.preset(org.other, day, "OFF")
    ward.day_shift(org.other, other)
    extra.overtime(conn, org.other, at(day, 9), at(day, 12), status=status)
    assert swap_submit(conn, org.staff, day, org.other, other)["error"] == "換到的班和對象的加班時間重疊，不能調班。"
    assert swap_submit(conn, org.other, other, org.staff, day)["error"] == "換到的班和你的加班時間重疊，不能調班。"
    assert move(conn, org.other, other, day)["error"] == "改到的時間和你的加班重疊，不能調班。"
    asked = ask(conn, org.staff, at(day, 8), at(day, 17), substitutes=covers((day, org.other)))
    assert asked["error"].endswith("代班人這段時間已有加班申請，不能代班。")
    # Overtime after the shift is no obstacle.
    extra.overtime(conn, org.staff, at(other, 17), at(other, 19), status=status)
    assert move(conn, org.staff, day, other).keys() == {"caseId"}


def test_no_overtime_where_a_pending_change_brings_a_shift(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, other = next_month(10), next_month(14)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.staff, other, "OFF")
    case = move(conn, org.staff, day, other)["caseId"]
    message = "加班時間與處理中的調班或代班重疊。"
    assert extra.quote(conn, org.staff, at(other, 9), at(other, 12))["problem"] == message
    assert extra.quote(conn, org.staff, at(other, 18), at(other, 20))["problem"] is None
    leave(conn, org.staff, "leaveWithdraw", caseId=case)
    assert extra.quote(conn, org.staff, at(other, 9), at(other, 12))["problem"] is None


def test_the_unit_sheet_keeps_leave_free(isolated_db):
    conn = isolated_db
    org = Org(conn)
    _, day = away(conn, org, org.staff)
    month = day.replace(day=1)
    source, number = conn.execute("""SELECT version_id, version_no FROM hr.roster_version
        WHERE department_id = %s AND month_start = %s AND status = 'effective'""", (org.unit, month)).fetchone()
    draft = conn.execute("""INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id)
        VALUES (%s, %s, %s, 'draft', %s) RETURNING version_id""", (org.unit, month, number + 1, org.head)).fetchone()[0]
    conn.execute("SELECT hr.roster_copy_version_days(%s, %s, '{}')", (source, draft))
    problems = lambda: conn.execute("SELECT hr.roster_unit_sheet_check(%s)", (draft,)).fetchone()[0]  # noqa: E731
    assert problems() == []
    row = conn.execute("""UPDATE hr.roster_day AS d SET day_kind = 'work', shift_code = s.shift_code, shift_type_id = s.shift_type_id,
          shift_type_version_id = s.shift_type_version_id
        FROM hr.roster_day AS s
        WHERE d.version_id = %(v)s AND d.employee_id = %(p)s AND d.work_date = %(day)s
          AND s.version_id = %(v)s AND s.employee_id = %(p)s AND s.work_date = %(day)s - 1
        RETURNING d.roster_day_id, d.shift_type_version_id""", {"v": draft, "p": org.staff, "day": day}).fetchone()
    if row[1] is None:
        conn.execute("INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at) VALUES (%s, 1, %s, %s)",
                     (row[0], at(day, 8), at(day, 17)))
    assert problems() == [{"employeeId": org.staff, "date": str(day), "kind": "leave", "message": "在請假期間內，請先銷假再排班"}]


# --- Shifts that have begun, and colleagues who have left -------------------------------------------------------------

def test_a_shift_that_has_begun_stays(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, later = today() + 2 * DAY, today() + 4 * DAY
    ward.day_shift(org.staff, day)
    ward.late_shift(org.other, day)
    for person in (org.staff, org.other):
        ward.preset(person, day + DAY, "OFF")
        ward.preset(person, later, "OFF")
    third = ward.person()
    ward.preset(third, day, "OFF")
    ward.day_shift(third, later)

    clock(conn, at(day, 7))
    assert str(day) in [row["date"] for row in month_of(conn, org.staff, day)["workDays"]]
    assert plan(conn, org.staff, day, org.other, day)["problem"] is None
    # Tomorrow's shift can still come to today before its hour.
    offered = lambda who, date, **f: [row["date"] for row in leave(conn, who, "swapDates", date=str(date), **f)["dates"]]  # noqa: E731
    assert str(day) in offered(third, later)

    clock(conn, at(day, 10))
    begun = {"status": 422, "error": "這班已開始，不能調班。"}
    assert str(day) not in [row["date"] for row in month_of(conn, org.staff, day)["workDays"]]
    assert move(conn, org.staff, day, day + DAY) == begun
    assert leave(conn, org.staff, "swapPeople", date=str(day)) == begun
    assert leave(conn, org.staff, "swapDates", date=str(day)) == begun
    assert swap_submit(conn, third, later, org.staff, day)["error"] == "對象這班已開始，不能換。"
    assert str(day) not in offered(third, later, targetId=org.staff)
    assert move(conn, third, later, day)["error"] == "改到的時間已過，不能調班。"
    assert str(day) not in offered(third, later)

    # Someone can still be named to cover today: the paper often follows the call.
    assert "caseId" in ask(conn, org.staff, at(day, 8), at(day, 17), substitutes=covers((day, third)), lateReason="急診")


@pytest.mark.parametrize("status", ["resigned", "on_leave"])
def test_nobody_who_left_is_given_a_shift(isolated_db, status):
    conn = isolated_db
    org = Org(conn)
    day = today() + 3 * DAY
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "OFF")
    case = ask(conn, org.staff, at(day, 8), at(day, 17), substitutes=covers((day, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    conn.execute("""UPDATE hr.employee SET employment_status = %s, resign_date = CASE WHEN %s = 'resigned' THEN current_date END
        WHERE employee_id = %s""", (status, status, org.other))
    assert finish(conn, org, case, 2) == {
        "status": 409, "error": f"{org.name(org.other)} 已離職或留職停薪，請退回申請人。"}
    assert state(conn, int(case))[0] == "submitted"
    assert by_date(attendance(conn, org.staff, day, day))
    assert decide(conn, org.head, case, "return", 2, "請改找代班人").get("error")
    assert decide(conn, org.chief, case, "return", 3, "請改找代班人")["caseId"] == case
