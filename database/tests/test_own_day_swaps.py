"""Exercise 調班 without a colleague: a shift moved to a day off of the applicant's own, from the days offered to the
new effective roster, with synthetic units in wjcch_db_test."""

from datetime import datetime, timedelta

import psycopg
import pytest
from psycopg.types.json import Jsonb

from test_employee_maintenance import isolated_db, make_admin, sign_in, token_hash  # noqa: F401
from test_email_notifications import give_email, waiting
from test_home_attention import items
from test_leave_requests import leave, leave_row
from test_my_attendance import TAIPEI, Ward, at, attendance, by_date, when
from test_punch_corrections import Org, decide, state, steps
from test_progress_notices import updates
from test_punch_roster_check import check
from test_shift_swaps import (a_case, application, draft_days, inbox, next_month, plan, snapshot,
                              sourced, swap_submit, today)


def own_plan(conn, person, day, other):
    return plan(conn, person, day, None, other)


def move(conn, actor, day, other, **fields):
    return leave(conn, actor, "swapSubmit", date=day.isoformat(), targetDate=other.isoformat(), **fields)


def approve_route(conn, org, case):
    """The managers' steps, the first ones without a colleague to agree: the head, then the chief notifying the hospital."""
    assert decide(conn, org.head, case, "approve", 1)["effective"] is False
    return decide(conn, org.chief, case, "approve", 2, hospital_action="notify")


def managed(conn, actor, case):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor, Jsonb({"action": "approvalCase", "caseId": case}))


def labels(changes):
    return [(c["date"], c["before"]["kind"], c["after"]["kind"]) for c in changes]


def test_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(13)

    def person(other_kind="OFF"):
        who = ward.person()
        ward.day_shift(who, day)
        if other_kind == "work":
            ward.day_shift(who, other)
        elif other_kind:
            ward.preset(who, other, other_kind)
        return who

    me = person()
    good = own_plan(conn, me, day, other)
    assert good["problem"] is None and len(good["days"]) == 2
    assert labels(good["changes"]) == [(day.isoformat(), "work", "off"), (other.isoformat(), "off", "work")]
    assert {c["employeeId"] for c in good["changes"]} == {me}

    yesterday = today() - timedelta(days=1)
    assert own_plan(conn, me, yesterday, other)["problem"] == "調班日期不能早於今天。"
    assert own_plan(conn, me, day, yesterday)["problem"] == "調班日期不能早於今天。"
    assert own_plan(conn, me, day, day)["problem"] == "請選擇另一天的休假日。"
    assert own_plan(conn, me, other, day)["problem"] == "這天沒有上班，不能調出。"
    assert own_plan(conn, person("work"), day, other)["problem"] == "改到的日子已有班，請選休假日。"
    assert own_plan(conn, ward.person(), day, other)["problem"] == "這天沒有已生效的班表。"
    # A month without an effective roster has no days off to move to.
    assert own_plan(conn, me, day, (day.replace(day=1) + timedelta(days=40)))["problem"] == "這天沒有已生效的班表。"

    asked = person()
    leave_row(conn, asked, "personal", 240, "submitted", starts=at(day, 8),
              shifts=[{"date": day.isoformat(), "minutes": 240, "whole": False}])
    assert own_plan(conn, asked, day, other)["problem"] == "這班已有請假或補打卡申請，不能調班。"
    corrected = person()
    conn.execute("""
        INSERT INTO hr.punch_correction(case_id, employee_id, work_date, snapshot, shift_start, shift_end, in_at, reason)
        VALUES (%s, %s, %s, '{}', %s, %s, %s, '忘了打卡')
    """, (a_case(conn, corrected, ward.unit, "punch_correction"), corrected, day, at(day, 8), at(day, 17), at(day, 8)))
    assert own_plan(conn, corrected, day, other)["problem"] == "這班已有請假或補打卡申請，不能調班。"

    # The shift would end after the next day's starts.
    night = ward.person()
    ward.shift(night, day, (at(day, 22), at(day, 30)))
    ward.preset(night, other, "OFF")
    following = other + timedelta(days=1)
    ward.shift(night, following, (at(following, 5), at(following, 13)))
    assert own_plan(conn, night, day, other)["problem"] == "改到這天後會和前後一天的班重疊。"

    # The days belong to the rosters of two units, whose shift types differ.
    moved = ward.person()
    ward.day_shift(moved, day)
    south = Ward(conn)
    south.preset(moved, (day.replace(day=1) + timedelta(days=33)), "OFF")
    assert own_plan(conn, moved, day, day.replace(day=1) + timedelta(days=33))["problem"] == "這兩天屬於不同單位的班表，不能調班。"


@pytest.mark.parametrize("status", ["submitted", "approved"])
def test_leave_around_the_days(isolated_db, status):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(14)
    closed = datetime.now(TAIPEI) if status == "approved" else None
    # A leave from the shift before the day off to the one after runs across it.
    me = ward.person()
    for shift in (day, other - timedelta(days=1), other + timedelta(days=1)):
        ward.day_shift(me, shift)
    ward.preset(me, other, "OFF")
    leave_row(conn, me, "personal", 960, status, closed_at=closed, starts=at(other - timedelta(days=1), 8),
              ends=at(other + timedelta(days=1), 17), shifts=[])
    assert own_plan(conn, me, day, other)["problem"] == "改到的時間已在請假期間內，不能調班。"

    away = ward.person()
    ward.day_shift(away, day)
    ward.preset(away, other, "OFF")
    case = leave_row(conn, away, "maternity", 480, status, closed_at=closed, starts=at(other, 0),
                     ends=at(other + timedelta(days=5), 0))
    conn.execute("UPDATE hr.leave_request SET by_day = true WHERE case_id = %s", (case,))
    assert own_plan(conn, away, day, other)["problem"] == "你這天已有長假申請，不能調班。"


def test_days_change_places_whole(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, other = next_month(10), next_month(8)
    for code in ("AL", "CL", "RQ", "R", "OFF"):
        me = ward.person()
        ward.shift(me, day, (at(day, 7), at(day, 11)), (at(day, 22), at(day, 30)))
        ward.preset(me, other, code)
        changes = own_plan(conn, me, day, other)["changes"]
        assert changes[0]["after"]["code"] == code and changes[0]["after"]["segments"] == []
        assert changes[0]["after"]["date"] == day.isoformat()
        assert [(when(s["start"]), when(s["end"])) for s in changes[1]["after"]["segments"]] == [
            (at(other, 7), at(other, 11)), (at(other, 22), at(other, 30))]


def test_days_offered(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, off, work = next_month(10), next_month(12), next_month(14)
    ward.day_shift(me, day)
    ward.preset(me, off, "AL")
    ward.day_shift(me, work)
    ward.preset(org.other, work, "OFF")
    offered = leave(conn, me, "swapDates", date=day.isoformat())
    assert leave(conn, me, "swapDates", date=day.isoformat(), targetId=None) == offered
    assert offered["mine"]["kind"] == "work"
    days = {entry["date"]: entry["day"] for entry in offered["dates"]}
    # Days left blank are days off too; nobody else's days are listed.
    assert days[off.isoformat()]["name"] == "特休假" and days[next_month(13).isoformat()]["kind"] == "off"
    assert day.isoformat() not in days and work.isoformat() not in days
    assert min(days) >= today().isoformat() and {key[:7] for key in days} == {day.strftime("%Y-%m")}
    assert leave(conn, me, "swapDates", date=off.isoformat())["dates"] == []
    assert leave(conn, me, "swapDates", date=(today() - timedelta(days=1)).isoformat()) == {
        "status": 422, "error": "調班日期不能早於今天。"}
    quote = leave(conn, me, "swapQuote", date=day.isoformat(), targetDate=off.isoformat())
    assert quote["problem"] is None and labels(quote["changes"]) == [
        (day.isoformat(), "work", "off"), (off.isoformat(), "off", "work")]
    assert quote["changes"][1]["after"]["start"] == at(off, 8).isoformat()
    assert quote["changes"][0]["after"]["name"] == quote["changes"][1]["before"]["name"] == "特休假"


def test_end_to_end(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, other = next_month(10), next_month(12)
    ward.day_shift(me, day)
    ward.preset(me, other, "AL")
    ward.late_shift(org.other, day)
    before = check(conn, "hr.annual_leave_balance(%s)", me)
    case = move(conn, me, day, other, reason="家裡有事")["caseId"]
    # No colleague to agree: the first manager has it at once.
    assert steps(conn, int(case)) == [(1, org.head, "approve", "waiting"), (2, org.chief, "approve", "waiting"),
                                      (3, org.executive, "decide", "waiting")]
    card = inbox(conn, org.head)["waiting"][0]
    assert (card["kind"], card["caseId"], card["target"], card["date"], card["targetDate"]) == (
        "swap", case, None, day.isoformat(), other.isoformat())
    listed = application(conn, me, day, case)
    assert (listed["kind"], listed["target"], listed["confirming"]) == ("swap", None, False)

    give_email(conn, org.head)
    mailed = [(kind, item["details"]["target"], item["details"]["targetDate"]) for _, _, kind, about, item
              in waiting(conn, org.head) if about == int(case)]
    assert mailed == [("shift_swap", None, other.isoformat())]

    seen = managed(conn, org.head, case)
    assert seen["swap"]["target"] is None and seen["swap"]["reason"] == "家裡有事"
    assert labels(seen["swap"]["changes"]) == [(day.isoformat(), "work", "off"), (other.isoformat(), "off", "work")]
    assert seen["swap"]["changes"][0]["after"]["name"] == "特休假"
    people = [{"date": day.isoformat(), "before": 2, "after": 1}, {"date": other.isoformat(), "before": 0, "after": 1}]
    assert seen["staffing"] == people
    assert [(row["employeeId"], row["scheduledBefore"], row["scheduledAfter"]) for row in seen["hours"]] == [(me, 480, 480)]
    mine = leave(conn, me, "leaveCase", caseId=case)
    assert mine["staffing"] is None and mine["hours"] is None and mine["canWithdraw"] is True

    # Both days wait with the case.
    busy = {"status": 409, "error": "這天已有處理中的調班或代班。"}
    assert move(conn, me, day, next_month(13)) == busy
    assert swap_submit(conn, org.other, day, me, day) == busy
    assert snapshot(conn, me, day)["kind"] == "work"

    assert approve_route(conn, org, case)["effective"] is True
    assert state(conn, int(case)) == ("approved", True)
    assert (snapshot(conn, me, day)["code"], snapshot(conn, me, day)["kind"]) == ("AL", "off")
    shift = by_date(attendance(conn, me, other, other))[other]["shift"]
    assert (when(shift["start"]), when(shift["end"])) == (at(other, 8), at(other, 17))
    assert [(item["of"], item["details"]["target"]) for item in updates(conn, me, "leave")][:1] == [("shift_swap", None)]
    # The 特休假 moved with the day, the colleague's shift did not, and the managers still read what they decided on.
    assert check(conn, "hr.annual_leave_balance(%s)", me) == before
    assert snapshot(conn, org.other, day)["kind"] == "work"
    assert managed(conn, org.head, case)["staffing"] == people
    assert sourced(conn, case) == 1
    for changed in (day, other):
        source = draft_days(conn, org.unit, changed.replace(day=1), [me])[(me, changed)]["source"]
        assert (source["caseId"], source["kind"], source["people"]) == (case, "swap", [me])


def test_blank_days_and_alone(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, other = next_month(10), next_month(12)
    ward.day_shift(me, day)
    # Nobody else of the unit is on the roster.
    assert leave(conn, me, "swapPeople", date=day.isoformat()) == {"people": []}
    case = move(conn, me, day, other)["caseId"]
    assert managed(conn, org.head, case)["staffing"] == [
        {"date": day.isoformat(), "before": 1, "after": 0}, {"date": other.isoformat(), "before": 0, "after": 1}]
    assert approve_route(conn, org, case)["effective"] is True
    assert snapshot(conn, me, day)["unscheduled"] is True
    moved = snapshot(conn, me, other)
    assert moved["kind"] == "work" and [when(moved["segments"][0]["start"]), when(moved["segments"][-1]["end"])] == [
        at(other, 8), at(other, 17)]


def test_across_months(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day = next_month(10)
    other = (day.replace(day=1) + timedelta(days=32)).replace(day=3)
    ward.day_shift(me, day)
    ward.preset(me, other, "OFF")
    case = move(conn, me, day, other)["caseId"]
    assert [(row["month"], row["scheduledBefore"], row["scheduledAfter"]) for row in managed(conn, org.head, case)["hours"]] == [
        (day.strftime("%Y-%m"), 480, 0), (other.strftime("%Y-%m"), 0, 480)]
    assert approve_route(conn, org, case)["effective"] is True
    assert sourced(conn, case) == 2


def test_return_and_resubmit(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, other, later = next_month(10), next_month(12), next_month(13)
    ward.day_shift(me, day)
    for off in (other, later):
        ward.preset(me, off, "OFF")
    case = move(conn, me, day, other)["caseId"]
    assert decide(conn, org.head, case, "return", 1, reason="請改日期")["effective"] is False
    listed = [item for item in items(conn, me, "leave") if item["kind"] == "swap"]
    assert [(item["caseId"], item["target"], item["targetDate"]) for item in listed] == [(case, None, other.isoformat())]
    again = move(conn, me, day, later, previousCaseId=case)["caseId"]
    assert leave(conn, me, "leaveCase", caseId=again)["previousCaseId"] == case
    assert leave(conn, me, "leaveWithdraw", caseId=again)["effective"] is False
    assert snapshot(conn, me, day)["kind"] == "work"


def test_changed_roster_refuses(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, other = next_month(10), next_month(12)
    ward.day_shift(me, day)
    ward.preset(me, other, "OFF")
    case = move(conn, me, day, other)["caseId"]
    decide(conn, org.head, case, "approve", 1)
    conn.execute("""
        UPDATE hr.roster_day SET shift_code = 'R', shift_type_id = (SELECT shift_type_id FROM hr.roster_shift_type
          WHERE department_id IS NULL AND code = 'R' AND kind = 'off')
        WHERE employee_id = %s AND work_date = %s
    """, (me, other))
    refusal = decide(conn, org.chief, case, "approve", 2, hospital_action="notify")
    assert refusal["error"] == "班表已異動，請退回申請人。"
    assert state(conn, int(case)) == ("submitted", False)


def test_table_and_switch(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me = org.staff
    day, other = next_month(10), next_month(12)
    ward.day_shift(me, day)
    ward.preset(me, other, "OFF")
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("INSERT INTO hr.shift_swap(case_id, employee_id, work_date, target_date, days) "
                     "VALUES (%s, %s, %s, %s, '[]')", (a_case(conn, me, org.unit, "shift_swap"), me, day, day))
    admin = make_admin(conn)
    login, token = sign_in(conn, admin), token_hash()

    def switch(action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    key = switch("start", employeeId=me)["switchId"]
    fields = {"date": day.isoformat(), "targetDate": other.isoformat()}
    assert switch("swapQuote", **fields)["problem"] is None
    case = switch("swapSubmit", switchId=key, **fields)["caseId"]
    assert conn.execute("SELECT employee_id, target_employee_id FROM hr.shift_swap WHERE case_id = %s",
                        (int(case),)).fetchone() == (me, None)
