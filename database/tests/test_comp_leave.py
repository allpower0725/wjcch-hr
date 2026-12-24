"""補休: the balance earned by overtime and set by HR, when it expires, 請假 and 補休假 that use it, and who can see it,
with synthetic units in wjcch_db_test."""

from datetime import date, timedelta
import json

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_data_initialization import initialize
from test_employee_maintenance import WEB_ROLES, department, detail, isolated_db, make_admin, sign_in, token_hash
from test_employee_maintenance_edit import editor, lookups, placed, settle
from test_employee_maintenance_edit import events as employee_events
from test_home_attention import next_month, roster_request
from test_leave_cancellation import cancel, managed
from test_leave_requests import approve_all, ask, leave, leave_row, set_opening, today
from test_long_leave import approved, away, month_after, next_day, refusal
from test_my_attendance import at
from test_overtime import overtime
from test_punch_corrections import Org, decide, events, state
from test_punch_roster_check import check
from test_roster_annual_leave import plan_days, send, take_effect
from test_shift_swaps import approve_route, confirmation, covers, plan, swap_submit, whole


def comp(conn, person):
    return conn.execute("SELECT hr.comp_leave_balance(%s)", (person,)).fetchone()[0]


def hours(conn, person):
    """Balance, waiting in 請假, planned in rosters and what is left, in hours."""
    found = comp(conn, person)
    return tuple(found[key] / 60 for key in ("balanceMinutes", "pendingMinutes", "plannedMinutes", "availableMinutes"))


def opening(conn, person, minutes, is_test=False):
    conn.execute("""
        INSERT INTO hr.comp_leave_opening(employee_id, minutes, is_test, set_by) VALUES (%s, %s, %s, %s)
        ON CONFLICT (employee_id) DO UPDATE SET minutes = excluded.minutes, is_test = excluded.is_test
    """, (person, minutes, is_test, person))


def exempt(conn, person, hired=None):
    """Overtime of someone who does not punch counts as approved, so a test can state how much was earned."""
    conn.execute("UPDATE hr.employee SET attendance_required = false, attendance_exception_reason = '責任制', hire_date = %s "
                 "WHERE employee_id = %s", (hired, person))


def earn(conn, person, day, length, **fields):
    return overtime(conn, person, at(day, 9), at(day, 9) + timedelta(minutes=length), **fields)


# --- the balance ------------------------------------------------------------------------------------------------------

def test_overtime_taken_as_leave_adds_up(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() - timedelta(days=9)
    assert comp(conn, org.staff) == {
        "set": False, "openingMinutes": 0, "isTest": False, "setAt": None, "earnedMinutes": 0, "balanceMinutes": 0,
        "pendingMinutes": 0, "plannedMinutes": 0, "availableMinutes": 0, "nextExpiry": None, "expiredMinutes": 0}
    # As far as the punches count: 17:00–19:00 left at 18:47.
    org.ward.day_shift(org.staff, day)
    org.ward.punch(org.staff, at(day, 7, 55))
    org.ward.punch(org.staff, at(day, 18, 47, 30))
    overtime(conn, org.staff, at(day, 17), at(day, 19))
    assert comp(conn, org.staff)["earnedMinutes"] == 107
    # 加班費, a request still waiting and one without punches add nothing.
    exempt(conn, org.other)
    earn(conn, org.other, day, 60, compensation="pay")
    earn(conn, org.other, day + timedelta(days=1), 60, status="submitted")
    earn(conn, org.other, day + timedelta(days=2), 125)
    overtime(conn, org.staff, at(day + timedelta(days=2), 9), at(day + timedelta(days=2), 12))
    assert (comp(conn, org.staff)["earnedMinutes"], comp(conn, org.other)["earnedMinutes"]) == (107, 125)

    opening(conn, org.other, 965)
    found = comp(conn, org.other)
    assert (found["set"], found["openingMinutes"], found["balanceMinutes"]) == (True, 965, 1090)
    leave_row(conn, org.other, "compensatory", 240, "approved", closed_at=at(today(), 0))
    leave_row(conn, org.other, "compensatory", 60, "submitted")
    leave_row(conn, org.other, "compensatory", 90, "withdrawn", closed_at=at(today(), 0))
    leave_row(conn, org.other, "personal", 480, "approved", closed_at=at(today(), 0))
    found = comp(conn, org.other)
    assert (found["balanceMinutes"], found["pendingMinutes"], found["availableMinutes"]) == (850, 60, 790)
    # Putting the opening right changes only itself: when it was set takes nothing out and puts nothing back.
    opening(conn, org.other, 65)
    found = comp(conn, org.other)
    assert (found["balanceMinutes"], found["availableMinutes"]) == (-50, -110)


def test_overtime_expires_in_the_order_it_was_worked(isolated_db):
    conn = isolated_db
    org = Org(conn)
    person = org.staff
    exempt(conn, person)
    now = today()
    old, older = now - timedelta(days=200), now - timedelta(days=230)
    recent, latest = now - timedelta(days=30), now - timedelta(days=10)
    for day, length in ((latest, 60), (old, 120), (recent, 90), (older, 180)):
        earn(conn, person, day, length)
    opening(conn, person, 480)

    def expires(day):
        return conn.execute("SELECT (%s::date + interval '6 months')::date::text", (day,)).fetchone()[0]

    def shown():
        found = comp(conn, person)
        return found["expiredMinutes"], found["nextExpiry"], found["balanceMinutes"]

    # Without a hire date there are only the 6 months.
    assert shown() == (300, {"date": expires(recent), "minutes": 90}, 930)
    # The opening is used first and never expires, then the oldest overtime.
    leave_row(conn, person, "compensatory", 480, "approved", closed_at=at(today(), 0))
    assert shown() == (300, {"date": expires(recent), "minutes": 90}, 450)
    leave_row(conn, person, "compensatory", 240, "approved", closed_at=at(today(), 0))
    assert shown() == (60, {"date": expires(recent), "minutes": 90}, 210)
    leave_row(conn, person, "compensatory", 90, "approved", closed_at=at(today(), 0))
    assert shown() == (0, {"date": expires(recent), "minutes": 60}, 120)
    leave_row(conn, person, "compensatory", 60, "approved", closed_at=at(today(), 0))
    assert shown() == (0, {"date": expires(latest), "minutes": 60}, 60)
    leave_row(conn, person, "compensatory", 120, "approved", closed_at=at(today(), 0))
    assert shown() == (0, None, -60)


def test_expired_hours_can_still_be_used(isolated_db):
    conn = isolated_db
    org = Org(conn)
    exempt(conn, org.staff)
    earn(conn, org.staff, today() - timedelta(days=300), 480)
    assert (comp(conn, org.staff)["expiredMinutes"], comp(conn, org.staff)["availableMinutes"]) == (480, 480)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    assert whole(conn, org.staff, day, kind="compensatory")["caseId"]


def test_overtime_expires_with_the_annual_leave_year(isolated_db):
    conn = isolated_db
    org = Org(conn)
    person = org.staff
    worked = today() - timedelta(days=5)
    year, half = timedelta(days=365), conn.execute("SELECT (%s::date + interval '6 months')::date", (worked,)).fetchone()[0]

    def expiry(hired):
        exempt(conn, person, hired)
        return date.fromisoformat(comp(conn, person)["nextExpiry"]["date"])

    earn(conn, person, worked, 60)
    soon = worked + timedelta(days=40)
    assert expiry(soon.replace(year=soon.year - 3)) == soon - timedelta(days=1)
    # Worked on the anniversary itself, it belongs to the year that starts, so the 6 months come first.
    assert expiry(worked.replace(year=worked.year - 2)) == half
    late = worked + timedelta(days=300)
    assert expiry(late.replace(year=late.year - 2)) == half
    assert expiry(worked - timedelta(days=20)) == half


# --- 請假 -------------------------------------------------------------------------------------------------------------

def test_leave_checks_the_balance_when_sent_and_when_approved(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, other = today() + timedelta(days=3), today() + timedelta(days=4)
    for shift in (day, other):
        org.ward.day_shift(org.staff, shift)
    assert ask(conn, org.staff, at(day, 8), at(day, 8, 30), kind="compensatory") == refusal("補休餘額不足。")
    opening(conn, org.staff, 485)
    case = whole(conn, org.staff, day, kind="compensatory")["caseId"]
    assert hours(conn, org.staff) == (485 / 60, 8, 0, 5 / 60)
    assert ask(conn, org.staff, at(other, 8), at(other, 8, 30), kind="compensatory") == refusal("補休餘額不足。")
    # 特休 is another balance.
    set_opening(conn, org.staff, 480)
    assert ask(conn, org.staff, at(other, 8), at(other, 8, 30), kind="annual")["caseId"]

    listed = leave(conn, org.staff, "leaves", month=day.strftime("%Y-%m"))
    assert listed["comp"] == comp(conn, org.staff)
    seen = leave(conn, org.head, "leaveCase", caseId=case)["leave"]
    assert (seen["type"], seen["annual"], seen["comp"]["balanceMinutes"], seen["comp"]["afterMinutes"]) == (
        "compensatory", None, 485, 5)
    opening(conn, org.staff, 475)
    decide(conn, org.head, case, "approve", 1)
    assert decide(conn, org.chief, case, "approve", 2, hospital_action="notify") == refusal("補休餘額不足，請退回申請人。", 409)
    assert (state(conn, int(case)), events(conn, int(case))) == (("submitted", False), ["submit", "approve"])
    opening(conn, org.staff, 480)
    assert decide(conn, org.chief, case, "approve", 2, hospital_action="notify")["effective"] is True
    assert hours(conn, org.staff) == (0, 0, 0, 0)


def test_leave_takes_half_an_hour_or_more_and_no_long_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.shift(org.staff, day, (at(day, 8, 15), at(day, 17)))
    opening(conn, org.staff, 960)
    assert ask(conn, org.staff, at(day, 8, 15), at(day, 8, 30), kind="compensatory") == refusal("請假時數至少 0.5 小時。")
    assert ask(conn, org.staff, at(day, 8, 15), at(day, 9), kind="compensatory")["caseId"]
    later = today() + timedelta(days=40)
    assert away(conn, org.staff, later, later + timedelta(days=40), kind="compensatory") == refusal(
        "補休請改用「依班次」申請。")


def test_leave_given_back_returns_the_hours(isolated_db):
    conn = isolated_db
    org = Org(conn)
    opening(conn, org.staff, 960)
    first = month_after(today())
    days = [first, first + timedelta(days=1)]
    for day in days:
        org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(days[0], 8), at(days[1], 17), kind="compensatory")["caseId"]
    approve_all(conn, org, case)
    assert hours(conn, org.staff) == (0, 0, 0, 0)
    given = cancel(conn, org.staff, case, last=days[0])["caseId"]
    seen = managed(conn, org.head, given)["cancel"]
    assert (seen["annual"], seen["comp"]["balanceMinutes"], seen["comp"]["afterMinutes"]) == (None, 0, 480)
    approve_all(conn, org, given)
    assert hours(conn, org.staff) == (8, 0, 0, 8)


def test_the_substitute_sees_neither_type_nor_balance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = month_after(today()) + timedelta(days=9)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "R")
    opening(conn, org.staff, 480)
    case = whole(conn, org.staff, day, kind="compensatory", substitutes=covers((day, org.other)))["caseId"]
    seen = confirmation(conn, org.other, case)
    text = json.dumps(seen, ensure_ascii=False)
    assert "compensatory" not in text and "balanceMinutes" not in text and "補休" not in text


# --- 補休假 in rosters ------------------------------------------------------------------------------------------------

def test_planned_days_are_set_aside_then_taken_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    days = [next_day(month, number) for number in (5, 6, 7)]
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days[:1], code="CL") == refusal(
        "補休餘額不足 8 小時，不能排補休假。")
    opening(conn, org.staff, 965)
    set_opening(conn, org.staff, 480)
    assert plan_days(conn, org.staff, org.unit, org.staff, month, days, code="CL") == refusal(
        "補休餘額不足，這次最多可排 2 天。")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[:2], code="CL")
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, days[2:], code="AL")
    assert hours(conn, org.staff) == (965 / 60, 0, 16, 5 / 60)
    annual = conn.execute("SELECT hr.annual_leave_balance(%s)", (org.staff,)).fetchone()[0]
    assert (annual["plannedMinutes"], annual["availableMinutes"]) == (480, 0)

    opening(conn, org.staff, 815)
    assert send(conn, org, org.staff, month) == refusal("補休餘額不足 2 小時 25 分，請減少補休假後再送出。")
    opening(conn, org.staff, 960)
    assert send(conn, org, org.staff, month)["submissionId"]
    take_effect(conn, org, month)
    assert hours(conn, org.staff) == (0, 0, 0, 0)


def test_past_drafts_are_checked_too(isolated_db):
    conn = isolated_db
    org = Org(conn)
    past = (today().replace(day=1) - timedelta(days=1)).replace(day=1)
    days = [next_day(past, number) for number in (3, 4)]
    opening(conn, org.staff, 480)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, past, days[:1], code="CL")
    assert plan_days(conn, org.staff, org.unit, org.staff, past, days[1:], code="CL") == refusal(
        "補休餘額不足 8 小時，不能排補休假。")


def test_a_swap_does_not_hand_it_over(isolated_db):
    conn = isolated_db
    org = Org(conn)
    given, taken = (month_after(today()) + timedelta(days=number) for number in (9, 10))
    org.ward.day_shift(org.staff, given)
    org.ward.preset(org.other, given, "CL")
    org.ward.day_shift(org.other, taken)
    org.ward.preset(org.staff, taken, "R")
    opening(conn, org.other, 480)
    assert hours(conn, org.other)[0] == 0
    case = swap_submit(conn, org.staff, given, org.other, taken, reason="家中有事")["caseId"]
    seen = leave(conn, org.staff, "leaveCase", caseId=case)
    text = json.dumps([seen, plan(conn, org.staff, given, org.other, taken)["changes"][0]["after"]], ensure_ascii=False)
    assert "補休" not in text and '"CL"' not in text
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert approve_route(conn, org, case)["effective"] is True
    now = check(conn, "hr.roster_effective_day(%s, %s)", org.staff, given)
    assert (now["code"], now["name"]) == ("R", "一般休假")
    assert hours(conn, org.other)[0] == 8


def test_long_leave_takes_the_day_instead(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = month_after(today()) + timedelta(days=9)
    org.ward.preset(org.staff, day, "CL")
    opening(conn, org.staff, 480)
    assert hours(conn, org.staff)[0] == 0
    approved(conn, org, org.staff, day - timedelta(days=1), month_after(today(), 3))
    assert hours(conn, org.staff)[0] == 8


def test_colleagues_see_a_day_off_and_no_balance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    opening(conn, org.staff, 965)
    assert "revision" in plan_days(conn, org.staff, org.unit, org.staff, month, [month], code="CL")
    seen = {day["employeeId"]: day for day in check(conn, "hr.roster_unit_view(%s, %s, %s)", org.other, org.unit, month)["days"]}
    assert (seen[org.staff]["code"], seen[org.staff]["name"]) == ("OFF", "休假")
    assert "補休" not in json.dumps(seen, ensure_ascii=False)

    def quota(actor):
        members = roster_request(conn, actor, "state", unitId=org.unit, month=month.strftime("%Y-%m"))["members"]
        return {int(person): member.get("compLeave") for person, member in members.items()}

    assert quota(org.staff) == {org.staff: {"set": True, "availableMinutes": 485}}
    managed_by = quota(org.head)
    assert (managed_by[org.staff], managed_by[org.other]) == (
        {"set": True, "availableMinutes": 485}, {"set": False, "availableMinutes": 0})
    assert set(quota(org.chief).values()) <= {None}


def test_the_day_off_choices(isolated_db):
    conn = isolated_db
    org = Org(conn)
    offered = [(shift["code"], shift["name"]) for shift in check(conn, "hr.roster_shift_options(%s)", org.unit)
               if shift["kind"] == "off" and shift["selectable"]]
    assert offered == [("R", "一般休假"), ("RQ", "預約休"), ("AL", "特休假"), ("CL", "補休假")]


# --- 員工資料維護 -----------------------------------------------------------------------------------------------------

def save(conn, login, request):
    return conn.execute("SELECT hr.employee_comp_leave_save(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def test_employee_comp_leave_save(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    head = people["department"]
    options = lookups(conn)
    inside = placed(conn, unit, options, hire_date=date(2020, 5, 6))
    outside = placed(conn, department(conn, 1, "sibling"), options)
    good = {"employeeId": inside, "minutes": 965}

    assert save(conn, token_hash(), good) == refusal("請重新登入。", 401)
    assert save(conn, sign_in(conn, people["employee"]), good) == refusal("沒有使用「員工資料維護」的權限。", 403)
    assert save(conn, login, {**good, "employeeId": outside}) == refusal("找不到這位員工，請重新載入。", 404)
    assert save(conn, login, {**good, "employeeId": head}) == refusal("不能設定自己的補休起始餘額。", 403)
    for minutes in (962, -5, 144005, 1.5):
        assert save(conn, login, {**good, "minutes": minutes}) == refusal("請輸入 0 到 2400 小時、以 5 分鐘為單位的時數。")
    assert save(conn, login, {**good, "note": "說" * 201}) == refusal("備註最多 200 字。")
    for malformed in ({"employeeId": inside}, {**good, "employeeId": "1"}, {**good, "minutes": "960"}, {**good, "note": 3},
                      {**good, "extra": 1}):
        assert save(conn, login, malformed) == refusal("補休資料的格式有誤，請重新載入後再試。", 400)
    assert comp(conn, inside)["set"] is False

    opening(conn, inside, 2100, is_test=True)
    assert detail(conn, login, inside)["employee"]["compLeave"]["isTest"] is True
    first = save(conn, login, {**good, "note": " 醫院紀錄 "})["employee"]["compLeave"]
    assert (first["openingMinutes"], first["isTest"], first["set"]) == (965, False, True)
    assert employee_events(conn, inside)[-1] == ("updated", head, [
        {"field": "compLeaveOpening", "before": "35 小時（測試值）", "after": "16 小時 5 分", "note": "醫院紀錄"}])
    settle(conn)
    save(conn, login, {**good, "minutes": 0})
    settle(conn)
    save(conn, login, {**good, "minutes": 35})
    assert [entry[2] for entry in employee_events(conn, inside)[-2:]] == [
        [{"field": "compLeaveOpening", "before": "16 小時 5 分", "after": "0 小時"}],
        [{"field": "compLeaveOpening", "before": "0 小時", "after": "35 分"}]]

    # What was asked for in the system is listed, so HR leaves it out of the opening.
    exempt(conn, inside)
    day = today() - timedelta(days=9)
    counted = earn(conn, inside, day, 95)
    waiting = earn(conn, inside, day + timedelta(days=1), 60, status="submitted")
    earn(conn, inside, day + timedelta(days=2), 60, compensation="pay")
    earn(conn, inside, day + timedelta(days=3), 60, status="withdrawn")
    listed = detail(conn, login, inside)["employee"]["compLeave"]
    assert [(row["caseId"], row["date"], row["status"], row["minutes"]) for row in listed["overtime"]] == [
        (str(waiting), str(day + timedelta(days=1)), "submitted", None), (str(counted), str(day), "approved", 95)]
    assert listed["earnedMinutes"] == 95

    admin = make_admin(conn)
    assert save(conn, sign_in(conn, admin), {"employeeId": admin, "minutes": 0})["employee"]["compLeave"]["set"] is True


def test_initialization_clears_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    opening(conn, org.staff, 965, is_test=True)
    counts = initialize(conn, login)["counts"]
    assert counts["comp_leave_opening"] >= 1
    assert initialize(conn, login, counts)["counts"] == counts
    assert comp(conn, org.staff)["set"] is False
    assert employee_events(conn, org.staff)[-1] == ("updated", admin, [
        {"field": "compLeaveOpening", "before": "16 小時 5 分（測試值）", "after": None, "note": "資料初始化"}])


# --- tables and access ------------------------------------------------------------------------------------------------

def test_constraints(isolated_db):
    conn = isolated_db
    org = Org(conn)

    def refused(statement, values, constraint):
        with pytest.raises(psycopg.errors.IntegrityError) as caught, conn.transaction():
            conn.execute(statement, values)
        assert caught.value.diag.constraint_name == constraint

    row = "INSERT INTO hr.comp_leave_opening(employee_id, minutes, is_test, set_by) VALUES (%s, %s, false, %s)"
    refused(row, (org.staff, -5, org.staff), "comp_leave_opening_minutes_check")
    refused(row, (org.staff, 7, org.staff), "comp_leave_opening_minutes_check")
    opening(conn, org.staff, 5)
    refused(row, (org.staff, 5, org.staff), "comp_leave_opening_pkey")
    leave_row(conn, org.staff, "compensatory", 60, "approved", closed_at=at(today(), 0))
    refused("""UPDATE hr.leave_request SET by_day = true, starts_at = '2026-12-01 00:00+08', ends_at = '2026-12-03 00:00+08'
        WHERE employee_id = %s""", (org.staff,), "leave_request_by_day_check")
    refused("UPDATE hr.leave_request SET leave_type = 'other' WHERE employee_id = %s", (org.staff,),
            "leave_request_leave_type_check")


def test_only_the_save_is_open_to_the_website(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND r.rolname = ANY(%s)
          AND p.proname IN ('comp_leave_balance', 'employee_comp_leave_save', 'roster_planned_leave')
        GROUP BY p.proname, p.prosecdef ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    assert functions == [("comp_leave_balance", False, []), ("employee_comp_leave_save", True, ["hr_web_pilot"] if pilot else []),
                         ("roster_planned_leave", False, [])]
    assert conn.execute("""
        SELECT c.relrowsecurity, bool_or(has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid = 'hr.comp_leave_opening'::regclass AND r.rolname = ANY(%s) GROUP BY c.relrowsecurity
    """, (list(WEB_ROLES),)).fetchall() == [(True, False)]
