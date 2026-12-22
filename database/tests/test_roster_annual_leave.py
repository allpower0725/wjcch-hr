"""Plan 特休假 in 班表編輯: what is set aside, taken off and given back, the checks on saving and sending, and what
colleagues can tell, with synthetic units in wjcch_db_test."""

from datetime import datetime, timedelta
import json

from test_admin_identity_switch import start, switch_request
from test_employee_maintenance import isolated_db, make_admin, sign_in
from test_home_attention import next_month, roster_request
from test_leave_cancellation import cancel
from test_leave_requests import approve_all, balance, leave, set_opening, today
from test_long_leave import approved, draft_save, month_after, next_day, refusal, send_roster
from test_my_attendance import TAIPEI, at, attendance, by_date
from test_punch_corrections import Org
from test_punch_roster_check import check
from test_shift_swaps import approve_route, confirmation, covers, plan, swap_submit, whole

UNSET = refusal("尚未設定特休起始餘額，請洽人事。")


def plan_days(conn, actor, unit, person, month, days, code="AL", note=None):
    revision = conn.execute("""
        SELECT coalesce(max(revision), 0) FROM hr.roster_version
        WHERE department_id = %s AND month_start = %s AND status = 'draft'
    """, (unit, month)).fetchone()[0]
    return conn.execute("""
        SELECT hr.roster_draft_save(%s, %s, %s, %s, %s, %s::date[], %s, '{}'::integer[], '{}'::integer[], %s, %s, false)
    """, (actor, unit, person, month, revision, days, "off" if code else None, code, note)).fetchone()[0]


def hours(conn, person):
    """Balance, waiting in 請假, planned in rosters and what is left, in hours."""
    found = balance(conn, person)
    return tuple(found[key] // 60 for key in ("balanceMinutes", "pendingMinutes", "plannedMinutes", "availableMinutes"))


def opened(conn, person, days, ago=1):
    """An opening balance set before anything in the test takes effect."""
    set_opening(conn, person, days * 480, set_at=datetime.now(TAIPEI) - timedelta(days=ago))


def send(conn, org, person, month):
    revision = conn.execute("SELECT max(revision) FROM hr.roster_version WHERE department_id = %s AND month_start = %s "
                            "AND status = 'draft'", (org.unit, month)).fetchone()[0]
    return send_roster(conn, org, person, month, revision)


def take_effect(conn, org, month):
    """Sends the unit's batch and approves it to the end of the route."""
    text = month.strftime("%Y-%m")
    case = roster_request(conn, org.head, "aggregate", scope="unit", unitId=org.unit, month=text)["caseId"]
    for actor in (org.chief, org.executive):
        seen = roster_request(conn, actor, "reviewCase", caseId=case)
        extra = {"hospitalAction": "approve"} if seen["needsHospitalAction"] else {}
        done = roster_request(conn, actor, "approve", caseId=case, position=seen["position"], **extra)
    assert done["effective"] is True
    return case


def test_planned_days_are_set_aside_then_taken_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    first, second = next_day(month, 5), next_day(month, 6)
    assert plan_days(conn, org.staff, org.unit, org.staff, month, [first]) == UNSET
    opened(conn, org.staff, 3)
    assert hours(conn, org.staff) == (24, 0, 0, 24)

    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [first, second])
    assert hours(conn, org.staff) == (24, 0, 16, 8)
    # Clearing a day or planning something else gives its hours back.
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [second], code=None)
    assert hours(conn, org.staff) == (24, 0, 8, 16)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [first], code="R")
    assert hours(conn, org.staff) == (24, 0, 0, 24)

    assert "revision" in plan_days(conn, org.head, org.unit, org.staff, month, [first, second])
    submission = send(conn, org, org.staff, month)["submissionId"]
    assert hours(conn, org.staff) == (24, 0, 16, 8)
    assert roster_request(conn, org.staff, "memberWithdraw", submissionId=submission)["submissionId"] == submission
    assert hours(conn, org.staff) == (24, 0, 16, 8)
    assert send(conn, org, org.staff, month)["submissionId"]
    take_effect(conn, org, month)
    assert hours(conn, org.staff) == (8, 0, 0, 8)
    # A colleague's roster of the month taking effect later writes a new version, which charges nothing again.
    assert "revision" in plan_days(conn, org.other, org.unit, org.other, month, [first], code="R")
    assert send(conn, org, org.other, month)["submissionId"]
    take_effect(conn, org, month)
    assert hours(conn, org.staff) == (8, 0, 0, 8)


def test_saving_checks_every_day_chosen(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    days = [next_day(month, number) for number in range(5, 9)]
    opened(conn, org.staff, 2)
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days) == refusal("特休餘額不足，這次最多可排 2 天。")
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    # Nothing of a refused save is left behind.
    assert conn.execute("SELECT count(*) FROM hr.roster_version WHERE department_id = %s", (org.unit,)).fetchone() == (0,)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[:2])
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days[2:3]) == refusal("特休餘額不足 8 小時，不能排特休假。")
    # Planning over days already set aside needs only the added ones.
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days[1:3]) == refusal("特休餘額不足，這次最多可排 1 天。")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[:2], note="返鄉")

    # HR lowering the opening leaves it below zero: shown as it is, and only what adds nothing can be saved.
    opened(conn, org.staff, 1)
    assert hours(conn, org.staff) == (8, 0, 16, -8)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[:2], note="改備註")
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days[2:3]) == refusal("特休餘額不足 8 小時，不能排特休假。")
    assert send(conn, org, org.staff, month) == refusal("特休餘額不足 8 小時，請減少特休假後再送出。")
    assert conn.execute("SELECT count(*) FROM hr.roster_member_submission WHERE employee_id = %s", (org.staff,)
                        ).fetchone() == (0,)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[:1], code=None)
    assert send(conn, org, org.staff, month)["submissionId"]


def test_leave_and_rosters_share_the_balance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    shift = today() + timedelta(days=2)
    org.ward.day_shift(org.staff, shift)
    planned = month_after(shift, 2)
    opened(conn, org.staff, 1)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, planned, [planned])
    assert whole(conn, org.staff, shift, kind="annual")["error"].startswith("特休餘額不足")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, planned, [planned], code=None)
    assert whole(conn, org.staff, shift, kind="annual")["caseId"]
    assert hours(conn, org.staff) == (8, 8, 0, 0)
    assert plan_days(conn, org.staff, org.unit, org.staff, planned, [planned]) == refusal("特休餘額不足 8 小時，不能排特休假。")


def test_past_drafts_hold_nothing_until_sent(isolated_db):
    conn = isolated_db
    org = Org(conn)
    past = (today().replace(day=1) - timedelta(days=1)).replace(day=1)
    days = [next_day(past, number) for number in (3, 4, 5)]
    opened(conn, org.staff, 2, ago=90)
    assert plan_days(conn, org.staff, org.unit, org.staff, past, days) == refusal("特休餘額不足，這次最多可排 2 天。")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, past, days[:2])
    assert plan_days(conn, org.staff, org.unit, org.staff, past, days[2:]) == refusal("特休餘額不足 8 小時，不能排特休假。")
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    month = next_month()
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month])
    assert send(conn, org, org.staff, past) == refusal("特休餘額不足 8 小時，請減少特休假後再送出。")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code=None)
    assert send(conn, org, org.staff, past)["submissionId"]
    assert hours(conn, org.staff) == (16, 0, 16, 0)


def test_a_draft_left_in_another_unit_holds_nothing(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    opened(conn, org.staff, 1)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month])
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (org.top, org.staff))
    assert hours(conn, org.staff) == (8, 0, 0, 8)


def test_the_opening_has_days_in_force_taken_off_already(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, other_day = (month_after(today()) + timedelta(days=number) for number in (9, 10))
    org.ward.preset(org.staff, day, "AL")
    org.ward.day_shift(org.other, day)
    opened(conn, org.staff, 3)
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    set_opening(conn, org.staff, 960)
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    # Working that day after all gives the hours back, as cancelling a leave from before the opening does.
    org.ward.day_shift(org.staff, other_day)
    org.ward.preset(org.other, other_day, "R")
    case = swap_submit(conn, org.other, day, org.staff, other_day, reason="互換")["caseId"]
    assert "error" not in leave(conn, org.staff, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    assert hours(conn, org.staff) == (24, 0, 0, 24)


def test_a_swap_does_not_hand_over_annual_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    given, taken = (month_after(today()) + timedelta(days=number) for number in (9, 10))
    org.ward.day_shift(org.staff, given)
    org.ward.preset(org.other, given, "AL")
    org.ward.day_shift(org.other, taken)
    org.ward.preset(org.staff, taken, "R")
    opened(conn, org.staff, 2)
    opened(conn, org.other, 2)
    assert (hours(conn, org.staff)[0], hours(conn, org.other)[0]) == (16, 8)

    case = swap_submit(conn, org.staff, given, org.other, taken, reason="家中有事")["caseId"]
    seen = leave(conn, org.staff, "leaveCase", caseId=case)
    text = json.dumps([seen, plan(conn, org.staff, given, org.other, taken)["changes"][0]["after"]], ensure_ascii=False)
    assert "特休" not in text and '"AL"' not in text
    assert {change["before"]["name"] for change in seen["swap"]["changes"] if change["before"]["kind"] == "off"} == {"休假"}
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    now = check(conn, "hr.roster_effective_day(%s, %s)", org.staff, given)
    assert (now["kind"], now["code"], now["name"]) == ("off", "R", "一般休假")
    assert check(conn, "hr.roster_effective_day(%s, %s)", org.other, given)["kind"] == "work"
    assert (hours(conn, org.staff)[0], hours(conn, org.other)[0]) == (16, 16)


def test_covering_a_shift_gives_the_day_back_until_the_leave_is_cancelled(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = month_after(today()) + timedelta(days=9)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "AL")
    opened(conn, org.other, 1)
    assert hours(conn, org.other) == (0, 0, 0, 0)
    case = whole(conn, org.staff, day, kind="sick", reason="看診", substitutes=covers((day, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    assert hours(conn, org.other) == (8, 0, 0, 8)

    # The hours are used elsewhere before the leave is given back, so the balance goes below zero and stays shown.
    month = month_after(today(), 3)
    assert "revision" in plan_days(conn, org.other, org.unit, org.other, month, [month])
    returned = cancel(conn, org.staff, case, reason="不用看診了")["caseId"]
    seen = json.dumps(confirmation(conn, org.other, returned), ensure_ascii=False)
    assert "特休" not in seen and '"AL"' not in seen
    leave(conn, org.other, "swapConfirm", caseId=returned)
    assert approve_route(conn, org, returned)["effective"] is True
    assert check(conn, "hr.roster_effective_day(%s, %s)", org.other, day)["code"] == "AL"
    assert hours(conn, org.other) == (0, 0, 8, -8)


def test_long_leave_takes_the_day_instead(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = month_after(today()) + timedelta(days=9)
    draft = month_after(today(), 2)
    org.ward.preset(org.staff, day, "AL")
    opened(conn, org.staff, 2)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, draft, [draft])
    assert hours(conn, org.staff) == (8, 0, 8, 0)
    case = approved(conn, org, org.staff, day - timedelta(days=1), month_after(today(), 3))
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    # With an opening set meanwhile the day was not taken off, so it is once the leave no longer covers it.
    set_opening(conn, org.staff, 960)
    assert hours(conn, org.staff) == (16, 0, 0, 16)
    returned = cancel(conn, org.staff, case, reason="提前銷假")["caseId"]
    assert approve_all(conn, org, returned)["effective"] is True
    assert hours(conn, org.staff) == (8, 0, 8, 0)


def test_colleagues_cannot_tell_who_planned_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    text = month.strftime("%Y-%m")
    opened(conn, org.staff, 2)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], note="出國")
    assert "revision" in plan_days(conn, org.other, org.unit, org.other, month, [month], code="R")
    seen = {day["employeeId"]: day for day in check(conn, "hr.roster_unit_view(%s, %s, %s)", org.other, org.unit, month)["days"]}
    assert (seen[org.staff]["code"], seen[org.staff]["name"], "shiftId" in seen[org.staff]) == ("OFF", "休假", False)
    assert "特休" not in json.dumps(seen, ensure_ascii=False)
    assert (seen[org.other]["code"], "name" in seen[org.other]) == ("R", False)
    mirrored = {day["employeeId"]: day for day in check(conn, "hr.roster_unit_view(%s, %s, %s)", org.staff, org.unit, month)["days"]}
    assert mirrored[org.staff]["code"] == "AL"
    # A colleague's 一般休假 reads the same, or the difference would tell.
    assert {k: v for k, v in mirrored[org.other].items() if k != "employeeId"} == {
        k: v for k, v in seen[org.staff].items() if k != "employeeId"}

    def quota(actor):
        members = roster_request(conn, actor, "state", unitId=org.unit, month=text)["members"]
        return {int(person): member.get("annualLeave") for person, member in members.items()}

    assert quota(org.staff) == {org.staff: {"set": True, "availableMinutes": 480}}
    managed = quota(org.head)
    assert (managed[org.staff], managed[org.other]) == ({"set": True, "availableMinutes": 480}, {"set": False})
    # A manager further up reads the month without the balances.
    assert set(quota(org.chief).values() if org.staff in quota(org.chief) else [None]) == {None}


def test_an_identity_switch_plans_for_the_person(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    admin_login = sign_in(conn, make_admin(conn))
    token, switch = start(conn, admin_login, org.staff)

    def save(day):
        return switch_request(conn, admin_login, token, "saveDraft", switchId=switch, unitId=org.unit, employeeId=org.staff,
                              month=month.strftime("%Y-%m"), revision=0, dates=[str(day)], kind="off", starts=[], ends=[],
                              code="AL", note=None)

    assert save(month) == UNSET
    opened(conn, org.staff, 1)
    assert "revision" in save(month)
    assert hours(conn, org.staff) == (8, 0, 8, 0)


def test_the_day_off_choices(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    names = {shift["code"]: (shift["name"], shift["selectable"]) for shift in
             check(conn, "hr.roster_shift_options(%s)", org.unit) if shift["kind"] == "off"}
    assert (names["R"], names["AL"], "L" in names) == (("一般休假", True), ("特休假", True), False)
    assert plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="L")["status"] == 422
    # Days planned as 請假 before stay as they are.
    org.ward.preset(org.staff, month_after(today(), 2), "L")
    kept = {shift["code"]: shift["selectable"] for shift in check(conn, "hr.roster_shift_options(%s)", org.unit)}
    assert kept["L"] is False
    # Attendance of the person names the day; it takes no punch.
    day = month_after(today(), 2) + timedelta(days=1)
    org.ward.preset(org.staff, day, "AL")
    assert by_date(attendance(conn, org.staff, day, day))[day]["shift"] == {"kind": "off", "code": "AL", "name": "特休假"}
