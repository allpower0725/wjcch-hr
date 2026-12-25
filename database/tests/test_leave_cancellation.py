"""Exercise 銷假 (giving back an approved leave, all of it or its later part): the rules, 代班人, what approval changes
in hours, attendance, rosters and 特休, and who sees what, with synthetic units in wjcch_db_test."""

from datetime import datetime, timedelta

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_email_notifications import due_keys, waiting
from test_employee_maintenance import WEB_ROLES, isolated_db, make_admin, sign_in, token_hash
from test_home_attention import count, next_month, waits
from test_leave_requests import approve_all, ask, balance, leave, leave_row, set_opening, today
from test_long_leave import approved, away, draft_save, month_after, next_day, refusal, send_roster
from test_my_attendance import TAIPEI, at, attendance, by_date
from test_punch_corrections import Org, decide, events, state, steps, submit
from test_punch_roster_check import check
from test_shift_swaps import (
    application, approve_route, confirmation, cover_refused, covers, draft_days, inbox, later_month, month_of, snapshot,
    sourced, spans, swap_submit, whole,
)

PENDING = refusal("這件請假已有處理中的銷假。", 409)


def cancel(conn, actor, case, action="leaveSubmit", last=None, **fields):
    """What the 銷假 form sends: all of the leave, or up to the last day (or shift) that stays."""
    if last is not None:
        fields["lastDate"] = str(last)
    return leave(conn, actor, action, cancelCaseId=str(case), **fields)


def quote(conn, actor, case, last=None):
    return cancel(conn, actor, case, action="leaveQuote", last=last)


def row(conn, case):
    return conn.execute("SELECT ends_at, minutes, jsonb_array_length(shifts) FROM hr.leave_request WHERE case_id = %s",
                        (int(case),)).fetchone()


def kept(conn, case):
    return conn.execute("""
        SELECT leave_case_id, ends_at, minutes, before_ends_at, before_minutes, jsonb_array_length(before_shifts),
          jsonb_array_length(covers), reason FROM hr.leave_cancellation WHERE case_id = %s
    """, (int(case),)).fetchone()


def closed_at(conn, case):
    return conn.execute("SELECT closed_at FROM hr.approval_case WHERE case_id = %s", (int(case),)).fetchone()[0]


def case_of(conn, actor, case):
    return leave(conn, actor, "leaveCase", caseId=str(case))


def managed(conn, actor, case):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor, Jsonb({"action": "approvalCase", "caseId": str(case)}))


def three_shifts(conn, org, first=None):
    """An approved leave over three whole day shifts."""
    first = first or later_month()
    days = [first + timedelta(days=n) for n in range(3)]
    for day in days:
        org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(days[0], 8), at(days[2], 17))["caseId"]
    assert approve_all(conn, org, case)["effective"] is True
    return days, case


def covered(conn, org, day=None):
    """An approved one-shift leave whose shift a colleague covers."""
    day = day or later_month()
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "OFF")
    case = whole(conn, org.staff, day, kind="sick", reason="看診", substitutes=covers((day, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    return day, case


def leave_minutes(conn, person, month):
    return check(conn, "hr.employee_month_minutes(%s, %s, NULL)", person, month.replace(day=1))["leaveMinutes"]


# --- by shift ---------------------------------------------------------------------------------------------------------

def test_a_whole_leave_is_given_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days, case = three_shifts(conn, org)
    assert case_of(conn, org.staff, case)["canCancel"] is True
    assert managed(conn, org.head, case)["canCancel"] is False
    quoted = quote(conn, org.staff, case)
    assert (quoted["minutes"], quoted["problem"], quoted["changes"], quoted["days"]) == (1440, None, [], None)
    assert [s["date"] for s in quoted["shifts"]] == [str(day) for day in days]

    given = cancel(conn, org.staff, case, reason=" 行程取消 ")["caseId"]
    assert steps(conn, int(given))[0] == (1, org.head, "approve", "waiting")
    assert kept(conn, given) == (int(case), None, 1440, at(days[2], 17), 1440, 3, 0, "行程取消")
    # Until the last approval the leave stays as it is, and no other 銷假 joins this one.
    assert (state(conn, int(case))[0], leave_minutes(conn, org.staff, days[0])) == ("approved", 1440)
    assert case_of(conn, org.staff, case)["canCancel"] is False
    assert cancel(conn, org.staff, case) == PENDING

    [card] = inbox(conn, org.head)["waiting"]
    assert (card["kind"], card["caseId"], card["type"], card["endsAt"], card["minutes"], card["days"]) == (
        "cancel", given, "personal", None, 1440, None)
    seen = managed(conn, org.head, given)
    assert (seen["type"], seen["cancel"]["leaveCaseId"], seen["cancel"]["reason"], seen["cancel"]["problem"]) == (
        "leave_cancel", case, "行程取消", None)
    expected = [(org.staff, days[0].strftime("%Y-%m"), 1440, 1440, 1440, 0)]

    def hours():
        return [(h["employeeId"], h["month"], h["scheduledBefore"], h["scheduledAfter"], h["leaveBefore"], h["leaveAfter"])
                for h in managed(conn, org.head, given)["hours"]]

    assert hours() == expected
    closed = closed_at(conn, case)
    assert approve_all(conn, org, given)["effective"] is True
    assert (state(conn, int(case)), state(conn, int(given))) == (("cancelled", True), ("approved", True))
    assert closed_at(conn, case) == closed
    assert row(conn, case) == (at(days[2], 17), 1440, 3)
    assert hours() == expected
    assert leave_minutes(conn, org.staff, days[0]) == 0
    assert "approved" not in by_date(attendance(conn, org.staff, days[0], days[0]))[days[0]]["shift"].get("leave", {})
    assert (application(conn, org.staff, days[0], case)["status"], month_of(conn, org.staff, days[0])["monthMinutes"]) == (
        "cancelled", 0)
    listed = application(conn, org.staff, days[0], given)
    assert (listed["kind"], listed["leaveCaseId"], listed["type"]) == ("cancel", case, "personal")
    after = case_of(conn, org.staff, case)
    assert (after["status"], after["canCancel"], [(c["caseId"], c["status"]) for c in after["cancellations"]]) == (
        "cancelled", False, [(given, "approved")])
    assert cancel(conn, org.staff, case) == refusal("只有已核准的請假可以銷假。", 409)
    # The time is free again.
    assert ask(conn, org.staff, at(days[0], 8), at(days[0], 12))["caseId"]


def test_an_early_end_keeps_the_shifts_before_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days, case = three_shifts(conn, org)
    pick = refusal("請選擇最後請假的班次。")
    assert cancel(conn, org.staff, case, last=days[2]) == pick
    assert cancel(conn, org.staff, case, last=days[0] - timedelta(days=1)) == pick
    assert cancel(conn, org.staff, case, last="12/24") == refusal("請檢查最後請假日。")
    assert cancel(conn, org.staff, case, last="2027-02-30") == refusal("請假資料格式有誤。")
    assert [s["date"] for s in quote(conn, org.staff, case, last=days[0])["shifts"]] == [str(days[1]), str(days[2])]

    first = cancel(conn, org.staff, case, last=days[1])["caseId"]
    assert kept(conn, first)[1:5] == (at(days[1], 17), 480, at(days[2], 17), 1440)
    assert approve_all(conn, org, first)["effective"] is True
    assert (state(conn, int(case))[0], row(conn, case)) == ("approved", (at(days[1], 17), 960, 2))
    seen = case_of(conn, org.staff, case)
    assert (seen["canCancel"], seen["leave"]["minutes"]) == (True, 960)
    assert datetime.fromisoformat(seen["leave"]["originalEndsAt"]) == at(days[2], 17)
    assert leave_minutes(conn, org.staff, days[0]) == 960
    assert ask(conn, org.staff, at(days[2], 8), at(days[2], 12))["caseId"]

    # Again, down to one shift, which can only be given back whole.
    second = cancel(conn, org.staff, case, last=days[0])["caseId"]
    approve_all(conn, org, second)
    assert row(conn, case) == (at(days[0], 17), 480, 1)
    seen = case_of(conn, org.staff, case)
    assert datetime.fromisoformat(seen["leave"]["originalEndsAt"]) == at(days[2], 17)
    assert [c["caseId"] for c in seen["cancellations"]] == [second, first]
    assert cancel(conn, org.staff, case, last=days[0]) == pick
    assert approve_all(conn, org, cancel(conn, org.staff, case)["caseId"])["effective"] is True
    assert state(conn, int(case))[0] == "cancelled"
    # What was closed earlier still reads as it was sent.
    assert [s["date"] for s in case_of(conn, org.staff, first)["cancel"]["shifts"]] == [str(days[2])]


def test_only_the_last_seven_days_come_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    old, edge = today() - timedelta(days=8), today() - timedelta(days=7)
    for day in (old, edge):
        org.ward.day_shift(org.staff, day)
    shifts = [{"date": str(d), "start": at(d, 8).isoformat(), "end": at(d, 17).isoformat(), "minutes": 480, "whole": True}
              for d in (old, edge)]
    case = leave_row(conn, org.staff, "sick", 960, "approved", starts=at(old, 8), ends=at(edge, 17), shifts=shifts,
                     closed_at=datetime.now(TAIPEI) - timedelta(days=1))
    late = f"只能取消 {edge.month} 月 {edge.day} 日以後的請假。"
    assert quote(conn, org.staff, case)["problem"] == late
    assert cancel(conn, org.staff, case) == refusal(late)
    given = cancel(conn, org.staff, case, last=old)["caseId"]
    assert approve_all(conn, org, given)["effective"] is True
    # The past shift counts again: without punches both ends are missing and can be corrected.
    assert by_date(attendance(conn, org.staff, edge, edge))[edge]["shift"]["in"]["state"] == "missing"
    assert "caseId" in submit(conn, org.staff, edge, inAt=f"{edge}T08:00", outAt=f"{edge}T17:00")
    assert case_of(conn, org.staff, case)["canCancel"] is False


def test_only_the_applicant_of_an_approved_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = later_month()
    org.ward.day_shift(org.staff, day)
    case = whole(conn, org.staff, day)["caseId"]
    not_yet = refusal("只有已核准的請假可以銷假。", 409)
    assert cancel(conn, org.staff, case) == not_yet
    approve_all(conn, org, case)
    missing = refusal("找不到這件請假申請。", 404)
    assert cancel(conn, org.other, case) == missing
    assert cancel(conn, org.head, case) == missing
    assert cancel(conn, org.staff, 999999999) == missing
    assert cancel(conn, org.staff, "x") == refusal("請檢查請假申請。", 400)
    assert cancel(conn, org.staff, case, reason="長" * 201) == refusal("銷假說明最多 200 字。")
    assert case_of(conn, org.other, case) == missing


def test_withdraw_return_and_send_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days, case = three_shifts(conn, org)
    first = cancel(conn, org.staff, case)["caseId"]
    assert case_of(conn, org.staff, first)["canWithdraw"] is True
    assert leave(conn, org.staff, "leaveWithdraw", caseId=first)["effective"] is False
    assert (state(conn, int(first))[0], state(conn, int(case))[0]) == ("withdrawn", "approved")

    second = cancel(conn, org.staff, case)["caseId"]
    assert decide(conn, org.head, second, "return", 1, "請改為提前結束")["effective"] is False
    seen = case_of(conn, org.staff, second)
    assert (seen["canResubmit"], len(seen["cancel"]["beforeShifts"])) == (True, 3)
    assert waits(conn, org.staff, "leave") == 1
    wrong = refusal("找不到可重新送出的退回案件。")
    assert cancel(conn, org.staff, case, previousCaseId=first) == wrong
    assert cancel(conn, org.staff, case, previousCaseId=case) == wrong
    third = cancel(conn, org.staff, case, last=days[0], previousCaseId=second)["caseId"]
    assert waits(conn, org.staff, "leave") == 0
    assert decide(conn, org.head, third, "reject", 1, "人力不足")["effective"] is False
    assert (state(conn, int(third))[0], state(conn, int(case))[0], row(conn, case)[1]) == ("rejected", "approved", 1440)
    fourth = cancel(conn, org.staff, case)["caseId"]
    decide(conn, org.head, fourth, "approve", 1)
    assert leave(conn, org.staff, "leaveWithdraw", caseId=fourth) == refusal("案件已有簽核動作，無法取回。", 409)


# --- 代班人 -------------------------------------------------------------------------------------------------------------

def test_the_substitute_agrees_and_gets_the_day_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    before_day = later_month()
    org.ward.preset(org.other, before_day + timedelta(days=1), "OFF")
    day, case = covered(conn, org, before_day)
    assert spans(snapshot(conn, org.other, day))
    quoted = quote(conn, org.staff, case)
    assert [(c["employee"], c["date"], c["before"]["kind"], c["after"]["kind"]) for c in quoted["changes"]] == [
        (org.name(org.other), str(day), "work", "off")]
    assert [(p["employeeId"], p["name"]) for p in quoted["people"]] == [(org.other, org.name(org.other))]
    given = cancel(conn, org.staff, case, reason="不用看診了")["caseId"]
    assert steps(conn, int(given))[:2] == [(1, org.other, "confirm", "waiting"), (2, org.head, "approve", "waiting")]
    asked = confirmation(conn, org.other, given)
    assert (asked["kind"], asked["reason"], len(asked["changes"])) == ("cancel", None, 1)
    assert application(conn, org.staff, day, given)["confirming"] is True
    assert inbox(conn, org.head)["waiting"] == []

    # The 代班人 sees their own day and not why, in the 銷假 as in the leave.
    seen = case_of(conn, org.other, given)
    assert (seen["canConfirm"], seen["hours"]) == (True, None)
    assert [seen["cancel"][key] for key in ("type", "reason", "shifts", "beforeShifts", "annual", "problem")] == [
        None, None, [], [], None, None]
    assert len(seen["cancel"]["changes"]) == 1

    # The day it would put back takes no other 調班 or 代班 meanwhile.
    assert check(conn, "hr.roster_case_busy(%s, %s, NULL)", [org.other], [day]) is True
    assert check(conn, "hr.roster_case_busy(%s, %s, %s)", [org.other], [day], int(given)) is False

    assert leave(conn, org.other, "swapConfirm", caseId=given)["effective"] is False
    hours = {h["employeeId"]: (h["scheduledBefore"], h["scheduledAfter"], h["leaveBefore"], h["leaveAfter"])
             for h in managed(conn, org.head, given)["hours"]}
    assert hours == {org.staff: (480, 480, 480, 0), org.other: (480, 0, 0, 0)}
    assert approve_route(conn, org, given)["effective"] is True
    assert (state(conn, int(case))[0], sourced(conn, given)) == ("cancelled", 1)
    assert snapshot(conn, org.other, day)["kind"] == "off"
    assert spans(snapshot(conn, org.staff, day)) == [(at(day, 8), at(day, 12)), (at(day, 13), at(day, 17))]
    assert "source" not in draft_days(conn, org.unit, day.replace(day=1), [org.other])[(org.other, day)]
    after = {h["employeeId"]: (h["scheduledBefore"], h["scheduledAfter"], h["leaveBefore"], h["leaveAfter"])
             for h in managed(conn, org.head, given)["hours"]}
    assert after == hours


def test_a_declining_substitute_sends_it_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, case = covered(conn, org)
    given = cancel(conn, org.staff, case)["caseId"]
    assert leave(conn, org.other, "swapDecline", caseId=given, reason="已安排好")["effective"] is False
    assert (state(conn, int(given))[0], state(conn, int(case))[0]) == ("returned", "approved")
    assert spans(snapshot(conn, org.other, day))
    assert case_of(conn, org.staff, case)["canCancel"] is True


def test_an_early_end_gives_back_only_its_substitutes(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first = later_month()
    days = [first + timedelta(days=n) for n in range(3)]
    third = org.ward.person()
    for day in days:
        org.ward.day_shift(org.staff, day)
        org.ward.preset(org.other, day, "OFF")
    # The last day was left blank for the third colleague, and is blank again afterwards.
    org.ward.preset(third, days[0], "OFF")
    case = ask(conn, org.staff, at(days[0], 8), at(days[2], 17), kind="sick",
               substitutes=covers((days[0], org.other), (days[2], third)))["caseId"]
    for person in (org.other, third):
        leave(conn, person, "swapConfirm", caseId=case)
    decide(conn, org.head, case, "approve", 3)
    assert decide(conn, org.chief, case, "approve", 4, hospital_action="notify")["effective"] is True

    assert quote(conn, org.staff, case, last=days[1])["changes"][0]["employeeId"] == third
    given = cancel(conn, org.staff, case, last=days[1])["caseId"]
    assert steps(conn, int(given))[0] == (1, third, "confirm", "waiting")
    leave(conn, third, "swapConfirm", caseId=given)
    assert approve_route(conn, org, given)["effective"] is True
    assert [s["employeeId"] for s in case_of(conn, org.staff, case)["leave"]["substitutes"]] == [org.other]
    assert snapshot(conn, third, days[2])["unscheduled"] is True
    assert spans(snapshot(conn, org.other, days[0]))
    # Taken off the leave, the colleague is still not told what kind it was.
    seen = case_of(conn, third, case)
    assert (seen["leave"]["type"], seen["leave"]["reason"], seen["cancellations"][0]["caseId"]) == (None, None, given)
    assert case_of(conn, org.other, case)["cancellations"] == []


def test_a_cover_that_moved_on_stops_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    name = org.name(org.other)
    third = ward.person()
    day = later_month()
    swap_day = day + timedelta(days=1)
    ward.day_shift(third, swap_day)
    ward.preset(org.other, swap_day, "OFF")
    ward.preset(third, day, "OFF")
    _, case = covered(conn, org, day)

    # Sent while the day was free, then the 代班人 asks for leave on it: the approval is undone and the case stays open.
    given = cancel(conn, org.staff, case)["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=given)
    decide(conn, org.head, given, "approve", 2)
    away_that_day = leave_row(conn, org.other, "sick", 240, "submitted", starts=at(day, 8), ends=at(day, 12))
    on_leave = cover_refused(day, f"代班人 {name} 這天已申請請假，不能銷假。", 409)
    assert decide(conn, org.chief, given, "approve", 3, hospital_action="notify") == on_leave
    assert (state(conn, int(given))[0], state(conn, int(case))[0]) == ("submitted", "approved")
    assert managed(conn, org.chief, given)["cancel"]["problem"] == on_leave["error"]
    assert decide(conn, org.chief, given, "return", 3, "代班人已請假")["effective"] is False
    assert cancel(conn, org.staff, case) == cover_refused(day, f"代班人 {name} 這天已申請請假，不能銷假。")
    conn.execute("UPDATE hr.approval_case SET status = 'withdrawn', closed_at = statement_timestamp() WHERE case_id = %s",
                 (away_that_day,))

    swapped = swap_submit(conn, org.other, day, third, swap_day)["caseId"]
    assert quote(conn, org.staff, case)["problem"] == cover_refused(
        day, f"代班人 {name} 這天有處理中的調班或代班，不能銷假。")["error"]
    leave(conn, third, "swapConfirm", caseId=swapped)
    assert approve_route(conn, org, swapped)["effective"] is True
    assert quote(conn, org.staff, case)["problem"] == cover_refused(
        day, f"代班人 {name} 這天的班表已變更，不能銷假。")["error"]


def test_a_cover_already_begun_stays(isolated_db):
    conn = isolated_db
    org = Org(conn)
    begun, later = today(), today() + timedelta(days=1)
    now = datetime.now(TAIPEI)
    org.ward.shift(org.staff, begun, (at(begun, 0), at(begun, 23, 30)))
    org.ward.shift(org.staff, later, (at(later, 8), at(later, 16)))
    for day in (begun, later):
        org.ward.preset(org.other, day, "OFF")
    case = ask(conn, org.staff, at(begun, 0), at(later, 16), lateReason="臨時",
               substitutes=covers((begun, org.other), (later, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    assert at(begun, 0) <= now
    assert cancel(conn, org.staff, case) == cover_refused(begun, f"代班人 {org.name(org.other)} 已開始代班，不能銷假。")
    assert cancel(conn, org.staff, case, last=begun)["caseId"]


def test_a_substitute_who_left_is_not_asked(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, case = covered(conn, org)
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = %s WHERE employee_id = %s",
                 (today(), org.other))
    assert quote(conn, org.staff, case)["people"] == []
    given = cancel(conn, org.staff, case)["caseId"]
    assert steps(conn, int(given))[0] == (1, org.head, "approve", "waiting")
    assert approve_all(conn, org, given)["effective"] is True
    assert snapshot(conn, org.other, day)["kind"] == "off"


# --- 長假 --------------------------------------------------------------------------------------------------------------

def test_long_leave_ends_early_and_the_days_open_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    following = month_after(month)
    first, last = today() + timedelta(days=1), next_day(following, 10)
    case = approved(conn, org, org.staff, first, last)

    def member(when):
        return check(conn, "hr.roster_member_states(%s, %s, %s, 25)", org.head, org.unit, when)[str(org.staff)]["status"]

    total = check(conn, "hr.roster_unit_stage(%s, %s, %s)", org.head, org.unit, month)["total"]
    assert member(month) == "leave"
    outside = refusal("最後請假日要在原請假期間內，並早於原結束日。")
    assert cancel(conn, org.staff, case, last=last) == outside
    assert cancel(conn, org.staff, case, last=first - timedelta(days=1)) == outside
    kept_until = next_day(month, 14)
    quoted = quote(conn, org.staff, case, last=kept_until)
    assert (quoted["days"], quoted["minutes"], quoted["emptyDays"], quoted["unrosteredDays"]) == (
        (last - kept_until).days, 0, 0, (last - kept_until).days)
    given = cancel(conn, org.staff, case, last=kept_until)["caseId"]
    [card] = inbox(conn, org.head)["waiting"]
    assert (card["byDay"], card["days"]) == (True, (last - kept_until).days)
    assert member(month) == "leave"
    assert approve_all(conn, org, given)["effective"] is True
    assert row(conn, case)[0] == at(kept_until + timedelta(days=1), 0)
    assert case_of(conn, org.staff, case)["leave"]["days"] == (kept_until - first).days + 1

    assert member(month) == "draft"
    assert check(conn, "hr.roster_unit_stage(%s, %s, %s)", org.head, org.unit, month)["total"] == total + 1
    blocked = refusal("選取的日期已核准長假，不能排班。")
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [kept_until]) == blocked
    saved = draft_save(conn, org.staff, org.unit, org.staff, month, [next_day(month, 15)])
    assert saved["revision"] == 1
    assert send_roster(conn, org, org.staff, month, 1)["submissionId"]
    assert month_of(conn, org.staff, month)["lastMonth"] == month_after(today(), 12).strftime("%Y-%m")


def test_long_leave_gives_back_rostered_shifts_and_tells_blank_days(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    first, last = next_day(month, 10), next_day(month, 13)
    case = approved(conn, org, org.staff, first, last)
    # The roster took effect after the leave was sent, with one shift inside it and the other days left blank.
    org.ward.day_shift(org.staff, next_day(month, 12))
    quoted = quote(conn, org.staff, case)
    assert (quoted["days"], quoted["minutes"], quoted["emptyDays"], quoted["unrosteredDays"]) == (4, 480, 3, 0)
    given = cancel(conn, org.staff, case)["caseId"]
    [hours] = managed(conn, org.head, given)["hours"]
    assert (hours["scheduledAfter"], hours["leaveBefore"], hours["leaveAfter"]) == (480, 480, 0)
    seen = managed(conn, org.head, given)["cancel"]
    assert (seen["emptyDays"], seen["minutes"], [s["date"] for s in seen["shifts"]]) == (3, 480, [str(next_day(month, 12))])
    assert approve_all(conn, org, given)["effective"] is True
    assert (state(conn, int(case))[0], kept(conn, given)[2]) == ("cancelled", 480)
    assert check(conn, "hr.long_leaves(%s, %s, %s, true)", [org.staff], first, last) == []
    # Given back whole, it is listed where it was sent and where it started, not in every month between.
    assert application(conn, org.staff, first, case)["status"] == "cancelled"
    assert application(conn, org.staff, today(), case)["status"] == "cancelled"


def test_begun_long_leave_can_still_end_early(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first, last = today() - timedelta(days=30), today() + timedelta(days=30)
    case = leave_row(conn, org.staff, "maternity", 1, "submitted", starts=at(first, 0), ends=at(last + timedelta(days=1), 0))
    conn.execute("UPDATE hr.leave_request SET by_day = true, minutes = 0 WHERE case_id = %s", (case,))
    conn.execute("UPDATE hr.approval_case SET status = 'approved', closed_at = statement_timestamp() WHERE case_id = %s", (case,))
    edge = today() - timedelta(days=7)
    late = refusal(f"只能取消 {edge.month} 月 {edge.day} 日以後的請假。")
    assert cancel(conn, org.staff, case) == late
    assert cancel(conn, org.staff, case, last=edge - timedelta(days=2)) == late
    assert cancel(conn, org.staff, case, last=edge - timedelta(days=1))["caseId"]


# --- 特休 --------------------------------------------------------------------------------------------------------------

def test_annual_leave_comes_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    set_opening(conn, org.staff, 1440, set_at=datetime.now(TAIPEI) - timedelta(days=1))
    first = later_month()
    days = [first, first + timedelta(days=1)]
    for day in days:
        org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(days[0], 8), at(days[1], 17), kind="annual")["caseId"]
    approve_all(conn, org, case)
    assert balance(conn, org.staff)["balanceMinutes"] == 480
    given = cancel(conn, org.staff, case, last=days[0])["caseId"]
    assert balance(conn, org.staff)["availableMinutes"] == 480
    annual = managed(conn, org.head, given)["cancel"]["annual"]
    assert (annual["balanceMinutes"], annual["afterMinutes"]) == (480, 960)
    approve_all(conn, org, given)
    assert balance(conn, org.staff)["balanceMinutes"] == 960

    # An opening set now has the remaining 480 taken out of it already, so giving that back adds it.
    set_opening(conn, org.staff, 600)
    assert balance(conn, org.staff)["balanceMinutes"] == 600
    approve_all(conn, org, cancel(conn, org.staff, case)["caseId"])
    assert (balance(conn, org.staff)["balanceMinutes"], balance(conn, org.staff)["availableMinutes"]) == (1080, 1080)
    # And one set after everything was given back already holds it.
    set_opening(conn, org.staff, 1080)
    assert balance(conn, org.staff)["balanceMinutes"] == 1080


# --- notices, access and tables ---------------------------------------------------------------------------------------

def test_email_and_home_count_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, case = covered(conn, org)
    people = (org.head, org.chief, org.staff, org.other)
    given = int(cancel(conn, org.staff, case)["caseId"])
    assert count(conn, org.other, "leave") == 1
    [(key, recipient, kind, _, item)] = waiting(conn, *people)
    assert (key, recipient, kind, item["path"]) == (
        f"case:{given}:1", org.other, "leave_cancel_confirm", f"/leave?case={given}")
    assert [(s["date"], s["day"]["kind"]) for s in item["details"]["shifts"]] == [(str(day), "work")]
    assert list(item["details"]) == ["shifts"]
    leave(conn, org.other, "swapConfirm", caseId=str(given))
    [(_, recipient, kind, _, item)] = waiting(conn, *people)
    assert (recipient, kind, item["path"]) == (org.head, "leave_cancel", f"/approvals?type=leave&case={given}")
    assert (item["details"]["type"], item["details"]["substitute"], item["details"]["endsAt"]) == (
        "sick", org.name(org.other), None)
    approve_route(conn, org, str(given))
    assert due_keys(conn, *people) == []


def test_identity_switch_gives_leave_back(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, case = covered(conn, org)
    login = sign_in(conn, make_admin(conn))

    def switch(token, action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    token = token_hash()
    key = switch(token, "start", employeeId=org.staff)["switchId"]
    assert switch(token, "leaveQuote", cancelCaseId=case)["minutes"] == 480
    given = switch(token, "leaveSubmit", switchId=key, cancelCaseId=case)["caseId"]
    assert switch(token, "leaveCase", caseId=given)["type"] == "leave_cancel"
    other = token_hash()
    key = switch(other, "start", employeeId=org.other)["switchId"]
    assert switch(other, "swapConfirm", switchId=key, caseId=given)["effective"] is False
    assert events(conn, int(given)) == ["submit", "confirm"]


def test_table_and_functions_are_private(isolated_db):
    conn = isolated_db
    names = ["leave_cancel_apply", "leave_cancel_card", "leave_cancel_detail", "leave_cancel_plan", "leave_cancel_request"]
    rows = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          EXISTS (SELECT 1 FROM pg_roles AS r WHERE r.rolname = ANY(%s) AND has_function_privilege(r.rolname, p.oid, 'EXECUTE'))
        FROM pg_proc AS p WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) ORDER BY p.proname
    """, (list(WEB_ROLES), names)).fetchall()
    assert rows == [(name, False, "hr", False) for name in names]
    assert conn.execute("""
        SELECT c.relrowsecurity, pg_get_userbyid(c.relowner), EXISTS (SELECT 1 FROM pg_roles AS r
          WHERE r.rolname = ANY(%s) AND has_table_privilege(r.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE'))
        FROM pg_class AS c WHERE c.oid = 'hr.leave_cancellation'::regclass
    """, (list(WEB_ROLES),)).fetchone() == (True, "hr", False)


def test_constraints(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days, case = three_shifts(conn, org)
    given = cancel(conn, org.staff, case, last=days[0])["caseId"]
    for change in ("minutes = -1", "ends_at = before_ends_at", "reason = ''", "reason = repeat('長', 201)",
                   "covers = '{}'", "before_shifts = '{}'", "before_minutes = -1"):
        with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
            conn.execute(f"UPDATE hr.leave_cancellation SET {change} WHERE case_id = %s", (int(given),))
    with pytest.raises(psycopg.errors.ForeignKeyViolation), conn.transaction():
        conn.execute("UPDATE hr.leave_cancellation SET leave_case_id = 0 WHERE case_id = %s", (int(given),))
    # Only a leave can be cancelled.
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("UPDATE hr.approval_case SET status = 'cancelled', closed_at = now() WHERE case_id = %s", (int(given),))
