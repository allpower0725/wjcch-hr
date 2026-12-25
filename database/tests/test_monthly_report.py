"""Exercise 月報與月結's read-only functions with synthetic units, rosters, punches and leave in wjcch_db_test."""

from datetime import date, timedelta

from psycopg.types.json import Jsonb

from test_employee_maintenance import (WEB_ROLES, department, employee, isolated_db, make_admin, sign_in, staff, token_hash)
from test_comp_leave import opening
from test_leave_requests import set_opening
from test_my_attendance import PAST, Ward, at, judge_breaks_from
from test_overtime import overtime, shift_fix
from test_punch_roster_check import check

MONTH = "2026-10"
FORBIDDEN = {"status": 403, "error": "您沒有使用月報與月結的權限。"}
DAY = [{"start": 480, "end": 720}, {"start": 780, "end": 1020}]


def ask(conn, login, view="shifts", **fields):
    return check(conn, "hr.my_monthly_report(%s, %s)", login, Jsonb({"view": view, **fields}))


def report(conn, login, month=MONTH, **fields):
    return ask(conn, login, month=month, **fields)


def group(result, unit):
    return next((item for item in result["groups"] if item["unitId"] == unit), None)


def row(result, unit, person):
    return next((item for item in group(result, unit)["people"] if item["employeeId"] == person), None)


def shifts(person):
    return [(item["code"], item["times"], item["dates"]) for item in person["shifts"]]


def on(*days):
    return [date(2026, 10, day).isoformat() for day in days]


def oct_(day):
    return date(2026, 10, day)


def own_type(conn, unit, code, *times, order=10):
    """A shift type of one unit, as 班別設定 keeps it: (type, version)."""
    type_id = conn.execute("""
        INSERT INTO hr.roster_shift_type(code, name, kind, sort_order, department_id) VALUES (%s, %s, 'work', %s, %s)
        RETURNING shift_type_id
    """, (code, f"{code}班", order, unit)).fetchone()[0]
    return type_id, version_of(conn, type_id, *times)


def version_of(conn, type_id, *times):
    version = conn.execute("""
        INSERT INTO hr.roster_shift_type_version(shift_type_id) VALUES (%s) RETURNING shift_type_version_id
    """, (type_id,)).fetchone()[0]
    for number, (start, end) in enumerate(times, 1):
        conn.execute("""
            INSERT INTO hr.roster_shift_type_segment(shift_type_version_id, segment_no, start_minute, end_minute)
            VALUES (%s, %s, %s, %s)
        """, (version, number, start, end))
    return version


def roster(conn, ward, person, day, code, type_id, version, *tuned):
    row_id = conn.execute("""
        INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind, shift_code, shift_type_id,
          shift_type_version_id) VALUES (%s, %s, %s, 'work', %s, %s, %s) RETURNING roster_day_id
    """, (ward.version(day), person, day, code, type_id, None if tuned else version)).fetchone()[0]
    for number, (start, end) in enumerate(tuned, 1):
        conn.execute("""
            INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at) VALUES (%s, %s, %s, %s)
        """, (row_id, number, start, end))


def leave(conn, person, kind, status, start, end, by_day=False):
    unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
    case = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, submitted_at, closed_at)
        VALUES ('leave', %s, %s, 'employee', %s, now(), CASE WHEN %s = 'approved' THEN now() END) RETURNING case_id
    """, (person, unit, status, status)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason, by_day)
        VALUES (%s, %s, %s, %s, %s, %s, '[]', '合成原因', %s)
    """, (case, person, kind, start, end, 0 if by_day else (end - start).seconds // 60, by_day))


def opened(conn):
    """A ward below a first-level department and the sign-in of a system administrator."""
    people, top, unit = staff(conn)
    ward = Ward(conn)
    conn.execute("UPDATE hr.department SET parent_id = %s WHERE department_id = %s", (top, ward.unit))
    return ward, people, top, sign_in(conn, make_admin(conn))


def test_access_is_for_the_hospital_level_administrators_and_grants(isolated_db):
    conn = isolated_db
    ward, people, _, admin_login = opened(conn)
    person = ward.person()
    ward.preset(person, PAST, "A")
    assert conn.execute("""
        SELECT title, default_levels, allow_grant FROM hr.access_feature WHERE feature_key = 'monthly_report'
    """).fetchone() == ("月報與月結", ["executive", "admin"], True)

    executive = sign_in(conn, people["executive"])
    for login in (executive, admin_login):
        assert ask(conn, login, "access") == {"allowed": True}
        assert row(report(conn, login), ward.unit, person)
    for role in ("department", "unit", "employee"):
        login = sign_in(conn, people[role])
        assert ask(conn, login, "access") == {"allowed": False}
        assert report(conn, login) == FORBIDDEN
        if role != "employee":
            continue
        # A grant opens the whole hospital, not the person's own unit alone, until it is revoked.
        given = conn.execute("""
            INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
            VALUES ('monthly_report', %s, %s, '合成指定') RETURNING grant_id
        """, (people[role], people["executive"])).fetchone()[0]
        assert row(report(conn, login), ward.unit, person)
        conn.execute("""
            UPDATE hr.access_feature_grant SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s,
              revoke_note = '合成移除' WHERE grant_id = %s
        """, (people["executive"], given))
        assert report(conn, login) == FORBIDDEN
    assert report(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}


def test_requests_are_checked(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    ward.preset(ward.person(), PAST, "A")
    invalid = {"status": 400, "error": "查詢的月份有誤。"}
    for month in (None, "", "2026-13", "2026-1", "1999-01", "2999-01", "x"):
        assert report(conn, login, month) == invalid, month
    for unit in (0, "x", 2147483647, "1 or 1", 99999999999):
        assert report(conn, login, unitId=unit)["status"] == 404, unit
    assert ask(conn, login, "other")["status"] == 400
    result = report(conn, login)
    assert result["month"] == MONTH and result["firstMonth"] <= MONTH <= result["lastMonth"]
    assert result["today"][:7] <= result["lastMonth"]


def test_shifts_are_counted_by_code_with_the_times_rostered(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    first, second = ward.person(employee_no="MR-1"), ward.person(employee_no="MR-2")
    early = own_type(conn, ward.unit, "E1", (480, 720), (780, 1020), order=5)
    night = own_type(conn, ward.unit, "N1", (1200, 1920), order=20)
    for day in (3, 1):
        roster(conn, ward, first, oct_(day), "E1", *early)
    # Changed for the day: still the same code, with its own times.
    roster(conn, ward, first, oct_(5), "E1", *early, (at(oct_(5), 8), at(oct_(5), 12)), (at(oct_(5), 12, 30), at(oct_(5), 16, 30)))
    # The unit changes the shift's times during the month: what was rostered before keeps its own.
    roster(conn, ward, first, oct_(7), "E1", early[0], version_of(conn, early[0], (540, 1020)))
    # Past midnight into November: a shift of the day it starts on, in October alone.
    roster(conn, ward, second, oct_(31), "N1", *night)
    roster(conn, ward, second, date(2026, 11, 1), "N1", *night)
    result = report(conn, login)
    assert shifts(row(result, ward.unit, first)) == [
        ("E1", DAY, on(1, 3)),
        ("E1", [{"start": 480, "end": 720}, {"start": 750, "end": 990}], on(5)),
        ("E1", [{"start": 540, "end": 1020}], on(7))]
    assert shifts(row(result, ward.unit, second)) == [("N1", [{"start": 1200, "end": 1920}], on(31))]
    assert [person["employeeId"] for person in group(result, ward.unit)["people"]] == [first, second]
    if result["lastMonth"] >= "2026-11":
        assert shifts(row(report(conn, login, "2026-11"), ward.unit, second)) == [
            ("N1", [{"start": 1200, "end": 1920}], ["2026-11-01"])]


def test_only_leave_of_the_whole_shift_takes_the_shift_away(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person = ward.person()
    for day in range(1, 7):
        ward.preset(person, oct_(day), "A")
    # The lunch between the parts need not be asked for; two cases may take a shift together.
    leave(conn, person, "sick", "approved", at(oct_(1), 8), at(oct_(1), 17))
    leave(conn, person, "personal", "approved", at(oct_(2), 8), at(oct_(2), 12))
    leave(conn, person, "annual", "submitted", at(oct_(3), 8), at(oct_(3), 17))
    leave(conn, person, "sick", "approved", at(oct_(4), 8), at(oct_(4), 12))
    leave(conn, person, "personal", "approved", at(oct_(4), 13), at(oct_(4), 17))
    # A shift nobody punched is still a shift.
    seen = row(report(conn, login), ward.unit, person)
    assert shifts(seen) == [("A", DAY, on(2, 3, 5, 6))]
    assert seen["leave"] == [{"date": on(1)[0], "types": ["sick"]}, {"date": on(4)[0], "types": ["personal", "sick"]}]


def test_days_off_by_kind_and_days_left_blank(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person = ward.person()
    for day, code in ((1, "R"), (2, "RQ"), (3, "AL"), (4, "CL"), (5, "L"), (6, "OFF"), (7, "A")):
        ward.preset(person, oct_(day), code)
    seen = row(report(conn, login), ward.unit, person)
    assert (seen["off"], seen["annual"], seen["comp"]) == (on(1, 2, 6), on(3), on(4))
    assert seen["leave"] == [{"date": on(5)[0], "types": []}]
    assert seen["blank"] == on(*range(8, 32))
    assert shifts(seen) == [("A", DAY, on(7))]


def test_long_leave_takes_every_date(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person, away = ward.person(), ward.person()
    for day, code in ((1, "A"), (10, "A"), (11, "R"), (12, "AL")):
        ward.preset(person, oct_(day), code)
    leave(conn, person, "maternity", "approved", at(oct_(10), 0), at(oct_(14), 0), by_day=True)
    leave(conn, away, "maternity", "approved", at(oct_(1), 0), at(date(2026, 12, 1), 0), by_day=True)
    result = report(conn, login)
    seen = row(result, ward.unit, person)
    assert seen["leave"] == [{"date": day, "types": ["maternity"]} for day in on(10, 11, 12, 13)]
    assert (shifts(seen), seen["off"], seen["annual"]) == ([("A", DAY, on(1))], [], [])
    assert row(result, ward.unit, away) is None
    listed = {item["employeeId"]: item for item in result["unrostered"]}
    assert listed[away]["longLeave"] is True and listed[ward.author]["longLeave"] is False


def test_people_are_counted_while_in_service(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    left = ward.person(employment_status="resigned", resign_date=oct_(4))
    joined = ward.person(hire_date=oct_(29))
    gone = ward.person(employment_status="resigned", resign_date=date(2026, 9, 30))
    later = ward.person(hire_date=date(2026, 11, 1))
    for person in (left, joined, gone, later):
        for day in (3, 5, 30):
            ward.preset(person, oct_(day), "A")
    result = report(conn, login)
    seen = row(result, ward.unit, left)
    assert (shifts(seen), seen["blank"], seen["resigned"], seen["joined"]) == ([("A", DAY, on(3))], on(1, 2, 4), on(4)[0], None)
    seen = row(result, ward.unit, joined)
    assert (shifts(seen), seen["blank"], seen["resigned"], seen["joined"]) == ([("A", DAY, on(30))], on(29, 31), None, on(29)[0])
    listed = {item["employeeId"] for item in result["unrostered"]}
    for person in (gone, later):
        assert row(result, ward.unit, person) is None and person not in listed


def test_rosters_stay_with_the_unit_they_were_made_for(isolated_db):
    conn = isolated_db
    ward, _, top, login = opened(conn)
    person, waiting = ward.person(), ward.person()
    ward.preset(person, oct_(1), "A")
    elsewhere = department(conn, top)
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (elsewhere, person))
    result = report(conn, login)
    assert row(result, ward.unit, person) and group(result, elsewhere) is None
    assert waiting in {item["employeeId"] for item in result["unrostered"]}
    # A picked unit brings those below it, and those without a roster by the unit they belong to.
    for unit, there in ((ward.unit, True), (top, True), (elsewhere, False)):
        picked = report(conn, login, unitId=unit)
        assert (picked["unitId"], group(picked, ward.unit) is not None) == (unit, there)
        assert (waiting in {item["employeeId"] for item in picked["unrostered"]}) is there
        assert unit in {item["id"] for item in picked["units"]}


def test_only_the_roster_in_effect_counts(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person = ward.person()
    ward.preset(person, oct_(1), "A")
    old = ward.versions[oct_(1)]
    ward.versions[oct_(1)] = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id)
        VALUES (%s, %s, 2, 'draft', %s) RETURNING version_id
    """, (ward.unit, oct_(1), ward.author)).fetchone()[0]
    ward.preset(person, oct_(1), "R")
    ward.preset(person, oct_(2), "A")
    # A draft changes nothing until it takes effect.
    seen = row(report(conn, login), ward.unit, person)
    assert (shifts(seen), seen["off"]) == ([("A", DAY, on(1))], [])
    conn.execute("UPDATE hr.roster_version SET status = 'superseded' WHERE version_id = %s", (old,))
    conn.execute("UPDATE hr.roster_version SET status = 'effective', effective_at = now() WHERE version_id = %s",
                 (ward.versions[oct_(1)],))
    seen = row(report(conn, login), ward.unit, person)
    assert (shifts(seen), seen["off"]) == ([("A", DAY, on(2))], on(1))


def chart(conn, login, month=MONTH, **fields):
    """The chart view of the month, with its people by id."""
    result = ask(conn, login, "chart", month=month, **fields)
    return result, {person["employeeId"]: person for person in result["people"]}


def test_charts_have_the_access_months_and_units_of_the_report(isolated_db):
    conn = isolated_db
    ward, people, top, login = opened(conn)
    person = ward.person()
    ward.preset(person, PAST, "A")
    result, found = chart(conn, login)
    shifts_view = report(conn, login)
    for key in ("today", "month", "firstMonth", "lastMonth", "units"):
        assert result[key] == shifts_view[key], key
    # Always the whole hospital, whichever unit is asked for, so the page changes units by itself.
    assert set(chart(conn, login, unitId=top)[1]) == set(found) and {person, people["executive"]} <= set(found)
    empty = department(conn, top)
    assert empty not in {unit["id"] for unit in result["units"]}
    assert empty in {unit["id"] for unit in chart(conn, login, unitId=empty)[0]["units"]}
    assert ask(conn, login, "chart", month=MONTH, unitId=2147483647)["status"] == 404
    assert ask(conn, login, "chart", month="1999-01") == {"status": 400, "error": "查詢的月份有誤。"}
    for role in ("department", "unit", "employee"):
        assert ask(conn, sign_in(conn, people[role]), "chart", month=MONTH) == FORBIDDEN
    assert ask(conn, token_hash(), "chart", month=MONTH)["status"] == 401


def test_chart_hours_are_the_roster_less_approved_leave(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    hourly = conn.execute("INSERT INTO hr.employment_type(name) VALUES ('計時') ON CONFLICT DO NOTHING RETURNING employment_type_id").fetchone()
    hourly = hourly or conn.execute("SELECT employment_type_id FROM hr.employment_type WHERE name = '計時'").fetchone()
    person, night, resting = ward.person(), ward.person(employment_type_id=hourly[0]), ward.person()
    for day in range(1, 5):
        ward.preset(person, oct_(day), "A")
    leave(conn, person, "sick", "approved", at(oct_(1), 8), at(oct_(1), 12))
    leave(conn, person, "personal", "submitted", at(oct_(2), 8), at(oct_(2), 17))
    # 20:00 to 08:00 on the last day: four hours belong to October and eight to November.
    ward.shift(night, oct_(31), (at(oct_(31), 20), at(date(2026, 11, 1), 8)))
    ward.preset(resting, oct_(1), "R")
    _, found = chart(conn, login)
    seen = {key: found[key]["month"] for key in (person, night, resting, ward.author)}
    hours = {key: (value["rostered"], value["workMinutes"], value["leaveMinutes"]) for key, value in seen.items()}
    assert hours == {person: (True, 1920, 240), night: (True, 240, 0), resting: (True, 0, 0), ward.author: (False, 0, 0)}
    assert (found[person]["hourly"], found[night]["hourly"]) == (False, True)
    # The same hours as 月結時數 has.
    for key in (person, night):
        assert conn.execute("SELECT hr.employee_month_minutes(%s, %s, NULL)", (key, oct_(1))).fetchone()[0] == {
            "workMinutes": seen[key]["workMinutes"], "leaveMinutes": seen[key]["leaveMinutes"]}


def test_chart_lateness_follows_the_judged_punches(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST)
    ward, _, _, login = opened(conn)
    person, exempt = ward.person(), ward.person(attendance_required=False, attendance_exception_reason="合成免打卡")
    without = ward.person(account=False)
    for who in (person, exempt, without):
        for day in (5, 6, 7, 8):
            ward.day_shift(who, oct_(day))
    for who in (person, exempt):
        for day, minute in ((5, 12), (6, 0), (7, 30)):
            ward.punch(who, at(oct_(day), 8, minute))
            ward.punch(who, at(oct_(day), 17, 5))
    # Put right by an approved 補打卡, so no longer late. The 8th has no punch: missing, not late.
    shift_fix(conn, person, oct_(7), at(oct_(7), 8), at(oct_(7), 17), in_at=at(oct_(7), 7, 55))
    # Back late from a break with punches of its own.
    split = ward.person()
    ward.shift(split, oct_(5), (at(oct_(5), 8), at(oct_(5), 12)), (at(oct_(5), 15), at(oct_(5), 19)))
    for hour, minute in ((7, 55), (12, 2), (15, 9), (19, 1)):
        ward.punch(split, at(oct_(5), hour, minute))
    _, found = chart(conn, login)
    late = {key: tuple(found[key]["month"][name] for name in ("punch", "judged", "lateCount", "lateMinutes"))
            for key in (person, split, exempt, without)}
    assert late == {person: (None, 3, 1, 12), split: (None, 2, 1, 9), exempt: ("exempt", 0, 0, 0),
                    without: ("none", 0, 0, 0)}


def test_chart_overtime_is_what_the_punches_confirm(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person = ward.person()
    for day in (5, 6, 7, 8):
        ward.day_shift(person, oct_(day))
        ward.punch(person, at(oct_(day), 7, 58))
    for day, hour, minute in ((5, 19, 0), (6, 18, 0), (7, 19, 0)):
        ward.punch(person, at(oct_(day), hour, minute))
    overtime(conn, person, at(oct_(5), 17), at(oct_(5), 19))
    # Left an hour early; the other cases are not approved, or have no punch at the end.
    overtime(conn, person, at(oct_(6), 17), at(oct_(6), 19), compensation="pay")
    overtime(conn, person, at(oct_(7), 17), at(oct_(7), 19), status="submitted")
    overtime(conn, person, at(oct_(8), 17), at(oct_(8), 19))
    _, found = chart(conn, login)
    assert (found[person]["month"]["overtimeComp"], found[person]["month"]["overtimePay"]) == (120, 60)
    assert found[person]["balance"]["compMinutes"] == 120


def test_chart_balances_are_todays_whatever_the_month(isolated_db):
    conn = isolated_db
    ward, _, top, login = opened(conn)
    person, unset = ward.person(hire_date=date(2020, 1, 1)), ward.person()
    ward.preset(person, oct_(1), "A")
    set_opening(conn, person, 960)
    opening(conn, person, 300)
    elsewhere = department(conn, top)
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (elsewhere, person))
    first, second = chart(conn, login)[1], chart(conn, login, chart(conn, login)[0]["today"][:7])[1]
    assert first[person]["balance"] == second[person]["balance"]
    # The month's numbers stay with the unit of its roster, the balances with the unit of today.
    assert (first[person]["month"]["unitId"], first[person]["balance"]["unitId"]) == (ward.unit, elsewhere)
    for key, name in ((person, "annual"), (person, "comp"), (unset, "annual"), (unset, "comp")):
        balance = conn.execute(f"SELECT hr.{name}_leave_balance(%s)->'balanceMinutes'", (key,)).fetchone()[0]
        assert first[key]["balance"][f"{name}Minutes"] == balance
    assert first[unset]["balance"] == {"unitId": ward.unit, "annualMinutes": None, "compMinutes": 0}


def test_chart_lists_people_of_the_month_and_of_today(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    left = ward.person(employment_status="resigned", resign_date=oct_(4))
    gone = ward.person(employment_status="resigned", resign_date=date(2026, 9, 30))
    later, joined = ward.person(hire_date=date(2026, 11, 1)), ward.person(hire_date=oct_(29))
    away = ward.person(employment_status="on_leave")
    for person in (left, gone, later, joined):
        for day in (3, 5, 30):
            ward.preset(person, oct_(day), "A")
    leave(conn, away, "maternity", "approved", at(oct_(1), 0), at(date(2026, 12, 1), 0), by_day=True)
    _, found = chart(conn, login)
    assert gone not in found
    assert found[later]["month"] is None and found[later]["balance"] is not None
    # Days rostered outside the dates of service are left out.
    assert (found[left]["month"]["resigned"], found[left]["month"]["workMinutes"], found[left]["balance"]) == (on(4)[0], 480, None)
    assert (found[joined]["month"]["joined"], found[joined]["month"]["workMinutes"]) == (on(29)[0], 480)
    assert (found[away]["month"]["onLeave"], found[away]["month"]["longLeave"], found[away]["month"]["rostered"]) == (
        True, True, False)
    assert found[away]["balance"] is not None


def test_web_roles_reach_the_entry_only(isolated_db):
    conn = isolated_db
    for role in WEB_ROLES:
        if not conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
            continue
        for function in ("hr.monthly_report(integer,jsonb)", "hr.monthly_report_people(date)",
                         "hr.my_monthly_report(bytea,jsonb)"):
            can = conn.execute("SELECT has_function_privilege(%s, %s, 'EXECUTE')", (role, function)).fetchone()[0]
            assert can is (role == "hr_web_pilot" and "my_" in function), (role, function)


def test_on_duty_is_counted_by_the_times_beside_the_shifts(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person, plain = ward.person(), ward.person()

    def duty_type(code, name, *times, order):
        type_id, version = own_type(conn, ward.unit, code, *times, order=order)
        conn.execute("UPDATE hr.roster_shift_type SET is_duty = true, name = %s WHERE shift_type_id = %s", (name, type_id))
        return type_id, version

    def put(day, version, someone=person):
        conn.execute("UPDATE hr.roster_day SET duty_version_id = %s WHERE employee_id = %s AND work_date = %s",
                     (version, someone, day))

    second, second_line = duty_type("ON2", "二線值班", (1440, 1920), order=31)
    first, first_line = duty_type("DUTY", "值班", (1440, 1920), order=30)
    for day, code in ((1, "A"), (2, "R"), (3, "A"), (4, "A"), (5, "A"), (6, "A"), (7, "L"), (10, "A"), (31, "A")):
        ward.preset(person, oct_(day), code)
        ward.preset(plain, oct_(day), code)
    before = report(conn, login)
    assert "duties" not in row(before, ward.unit, person)

    # On a day off, on a rostered 請假 day and on the last of the month, whose 值班 itself is in November.
    for day in (1, 2, 4, 5, 6, 7, 10, 31):
        put(oct_(day), first_line)
    put(oct_(3), second_line)
    # Its times changed: a day keeps those it was planned with.
    put(oct_(6), version_of(conn, first, (1440, 1980)))
    # Leave of the whole shift takes it away once approved, part of it or a request does not; long leave always does.
    leave(conn, person, "sick", "approved", at(oct_(4), 8), at(oct_(4), 17))
    leave(conn, person, "sick", "approved", at(oct_(1), 8), at(oct_(1), 12))
    leave(conn, person, "sick", "submitted", at(oct_(5), 8), at(oct_(5), 17))
    leave(conn, person, "maternity", "approved", at(oct_(10), 0), at(oct_(12), 0), by_day=True)
    result = report(conn, login)
    seen = row(result, ward.unit, person)
    times = [{"start": 1440, "end": 1920}]
    assert seen["duties"] == [
        {"code": "DUTY", "name": "值班", "sort": 30, "times": times, "dates": on(1, 2, 5, 7, 31)},
        {"code": "DUTY", "name": "值班", "sort": 30, "times": [{"start": 1440, "end": 1980}], "dates": on(6)},
        {"code": "ON2", "name": "二線值班", "sort": 31, "times": times, "dates": on(3)}]
    # It is no shift and no day of its own, and says nothing of anyone else.
    assert shifts(seen) == [("A", DAY, on(1, 3, 5, 6, 31))] and seen["off"] == on(2)
    assert row(result, ward.unit, plain) == row(before, ward.unit, plain)
    if result["lastMonth"] >= "2026-11":
        assert group(report(conn, login, "2026-11"), ward.unit) is None


def test_on_duty_goes_with_the_shift_to_a_substitute(isolated_db):
    conn = isolated_db
    ward, _, _, login = opened(conn)
    person, cover = ward.person(), ward.person()
    type_id, version = own_type(conn, ward.unit, "DUTY", (1440, 1920))
    conn.execute("UPDATE hr.roster_shift_type SET is_duty = true WHERE shift_type_id = %s", (type_id,))
    # As it stands once the leave is approved: the roster in force has the shift and its 值班 on the substitute.
    for someone in (person, cover):
        ward.preset(someone, oct_(1), "A")
        conn.execute("UPDATE hr.roster_day SET duty_version_id = %s WHERE employee_id = %s", (version, someone))
    leave(conn, person, "sick", "approved", at(oct_(1), 8), at(oct_(1), 17))
    result = report(conn, login)
    assert "duties" not in row(result, ward.unit, person)
    assert row(result, ward.unit, cover)["duties"][0]["dates"] == on(1)
