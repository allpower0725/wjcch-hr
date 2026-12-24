"""Exercise 單位出勤's read-only functions with synthetic units, rosters and punches in wjcch_db_test."""

from datetime import date, datetime, timedelta

from psycopg.types.json import Jsonb

from test_employee_maintenance import (WEB_ROLES, assign, department, employee, isolated_db, make_admin, sign_in, staff,
                                       token_hash)
from test_my_attendance import PAST, TAIPEI, Ward, at
from test_punch_roster_check import check

NOT_FOUND_UNIT = {"status": 404, "error": "找不到可查看的單位。"}
NOT_FOUND_PERSON = {"status": 404, "error": "找不到可查看的同仁。"}
FORBIDDEN = {"status": 403, "error": "您沒有使用單位出勤的權限。"}


def ask(conn, login, view, **fields):
    return check(conn, "hr.my_unit_attendance(%s, %s)", login, Jsonb({"view": view, **fields}))


def day_of(conn, login, day=PAST, **fields):
    return ask(conn, login, "day", date=day.isoformat(), **fields)


def ids(result):
    return {person["employeeId"] for person in result["people"]}


def grant(conn, person, by):
    return conn.execute("""
        INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
        VALUES ('unit_attendance', %s, %s, '合成指定') RETURNING grant_id
    """, (person, by)).fetchone()[0]


def test_scope_follows_assignments_and_grants(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    below = department(conn, unit)
    lowest = employee(conn, below)
    elsewhere = department(conn, top)
    outsider = employee(conn, elsewhere)
    admin = make_admin(conn)
    # An effective roster day opens October to everyone who may see this person.
    Ward(conn).day_shift(lowest, PAST)

    # The unit's manager sees the unit and everything below it, themselves and people on unpaid leave included.
    away = employee(conn, unit, employment_status="on_leave")
    gone = employee(conn, unit, employment_status="resigned", resign_date=PAST)
    later = employee(conn, unit, hire_date=PAST + timedelta(days=1))
    unit_login = sign_in(conn, people["unit"])
    seen = day_of(conn, unit_login)
    assert ids(seen) == {people["unit"], people["employee"], away, lowest}
    assert gone not in ids(seen) and later not in ids(seen)
    assert [(item["id"], item["depth"]) for item in seen["units"]] == [(unit, 0), (below, 1)]
    assert seen["unitId"] is None
    assert {person["employeeId"]: person["onLeave"] for person in seen["people"]}[away] is True
    assert later in ids(day_of(conn, unit_login, PAST + timedelta(days=1)))

    department_login = sign_in(conn, people["department"])
    assert ids(day_of(conn, department_login)) == {
        people["department"], people["unit"], people["employee"], away, lowest, outsider}
    assert set(people.values()) <= ids(day_of(conn, sign_in(conn, people["executive"])))
    assert {*people.values(), admin} <= ids(day_of(conn, sign_in(conn, admin)))

    # A picked unit brings the units below it; one outside the scope is not found.
    assert ids(day_of(conn, department_login, unitId=unit)) == {people["unit"], people["employee"], away, lowest}
    assert ids(day_of(conn, unit_login, unitId=below)) == {lowest}
    for hidden in (top, elsewhere, 1, 2147483647):
        assert day_of(conn, unit_login, unitId=hidden) == NOT_FOUND_UNIT
    assert ask(conn, unit_login, "person", employeeId=outsider, month="2026-10") == NOT_FOUND_PERSON
    assert ask(conn, unit_login, "person", employeeId=gone, month="2026-10") == NOT_FOUND_PERSON

    # Belonging to a unit gives nothing; a grant opens the person's own unit and those below it until it is revoked.
    plain = sign_in(conn, people["employee"])
    assert ask(conn, plain, "access") == {"allowed": False}
    assert day_of(conn, plain) == FORBIDDEN
    assert ask(conn, plain, "person", employeeId=people["employee"], month="2026-10") == FORBIDDEN
    given = grant(conn, people["employee"], admin)
    assert ask(conn, plain, "access") == {"allowed": True}
    assert ids(day_of(conn, plain)) == {people["unit"], people["employee"], away, lowest}
    conn.execute("""
        UPDATE hr.access_feature_grant SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s,
          revoke_note = '合成移除' WHERE grant_id = %s
    """, (admin, given))
    assert day_of(conn, plain) == FORBIDDEN

    assert day_of(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert ask(conn, token_hash(), "access") == {"status": 401, "error": "請重新登入。"}


def test_scope_leaves_out_the_managers_own_unit_and_ended_assignments(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    managed = department(conn, top)
    member = employee(conn, managed)
    manager = employee(conn, unit)
    assign(conn, managed, manager)
    Ward(conn).day_shift(member, PAST)
    login = sign_in(conn, manager)
    # They belong to one unit and manage another: only the managed one shows.
    assert ids(day_of(conn, login)) == {member}
    assert day_of(conn, login, unitId=unit) == NOT_FOUND_UNIT

    conn.execute("SAVEPOINT assigned")
    conn.execute("UPDATE hr.department_manager SET start_date = %s, end_date = %s WHERE employee_id = %s",
                 (PAST, datetime.now(TAIPEI).date() - timedelta(days=1), manager))
    assert day_of(conn, login) == FORBIDDEN
    conn.execute("ROLLBACK TO SAVEPOINT assigned")
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = %s WHERE department_id = %s",
                 (PAST, managed))
    assert day_of(conn, login) == FORBIDDEN


def ward_with_manager(conn):
    """A ward whose unit has a manager who signs in, below a first-level department of the hospital."""
    people, top, unit = staff(conn)
    ward = Ward(conn)
    ward.unit = unit
    return ward, people, sign_in(conn, people["unit"])


def test_attendance_is_what_each_person_sees(isolated_db):
    conn = isolated_db
    ward, people, login = ward_with_manager(conn)
    late, other, unscheduled = ward.person(), ward.person(attendance_required=False,
                                                         attendance_exception_reason="合成免打卡"), ward.person()
    first, last = date(2026, 10, 1), date(2026, 10, 31)
    for person in (late, other):
        ward.day_shift(person, PAST)
        ward.punch(person, at(PAST, 8, 12))
    ward.punch(unscheduled, at(PAST, 8))
    ward.shift(late, PAST + timedelta(days=1), (at(PAST, 47), at(PAST, 55)))

    day = day_of(conn, login)
    assert (day["first"], day["last"]) == (PAST.isoformat(),) * 2
    assert day["today"] == datetime.now(TAIPEI).date().isoformat()
    month = ask(conn, login, "month", month="2026-10")
    assert (month["first"], month["last"]) == (first.isoformat(), last.isoformat())
    for result, start, end in ((day, PAST, PAST), (month, first, last)):
        numbers = [person["employeeNo"] for person in result["people"]]
        assert numbers == sorted(numbers)
        found = {person["employeeId"]: person for person in result["people"]}
        for person in (late, other, unscheduled, people["employee"]):
            own = check(conn, "hr.attendance_shifts(%s, %s, %s)", person, start, end)
            assert {key: found[person][key] for key in own} == own
            assert set(found[person]) == {*own, "employeeId", "employeeNo", "name", "unitId", "unit", "jobTitle",
                                          "onLeave", "rostered", "longLeaves"}
        assert {person: found[person]["rostered"] for person in (late, other, unscheduled)} == {
            late: True, other: True, unscheduled: False}
        assert found[late]["longLeaves"] == []
    # A day off the roster in a month that has one is still a rostered month; another month is not.
    free = {person["employeeId"]: person for person in day_of(conn, login, PAST + timedelta(days=9))["people"]}
    assert free[late]["rostered"] is True and free[late]["days"] == []
    november = {person["employeeId"]: person for person in day_of(conn, login, date(2026, 11, 5))["people"]}
    assert november[late]["rostered"] is False

    seen = ask(conn, login, "person", employeeId=late, month="2026-10")
    assert set(seen) == {"employee", "attendance"}
    assert seen["employee"]["employeeId"] == late and seen["employee"]["unitId"] == ward.unit
    assert seen["attendance"] == check(conn, "hr.my_attendance(%s, %s)", sign_in(conn, late), first)


def test_dates_stay_where_there_is_something_to_see(isolated_db):
    conn = isolated_db
    ward, people, login = ward_with_manager(conn)
    today = datetime.now(TAIPEI).date()
    this_month = today.replace(day=1)
    next_month = (this_month + timedelta(days=32)).replace(day=1)
    after = (next_month + timedelta(days=32)).replace(day=1)
    planned, unplanned = ward.person(), ward.person()
    ward.day_shift(planned, PAST)
    invalid = {"status": 400, "error": "查詢的日期有誤。"}

    result = day_of(conn, login, today)
    assert (result["firstMonth"], result["lastMonth"]) == ("2026-10", this_month.strftime("%Y-%m"))
    assert day_of(conn, login, date(2026, 9, 30)) == invalid
    assert day_of(conn, login, next_month) == invalid

    ward.day_shift(planned, next_month + timedelta(days=4))
    assert day_of(conn, login, today)["lastMonth"] == next_month.strftime("%Y-%m")
    ahead = {person["employeeId"]: person for person in day_of(conn, login, next_month + timedelta(days=4))["people"]}
    assert ahead[planned]["days"][0]["shift"]["phase"] == "upcoming" and ahead[unplanned]["rostered"] is False
    assert day_of(conn, login, after) == invalid

    def opened(person, month):
        return ask(conn, login, "person", employeeId=person, month=month.strftime("%Y-%m"))

    # Next month opens for the person whose roster reaches it; the other one's opens at this month instead.
    assert opened(planned, next_month)["attendance"]["month"] == next_month.strftime("%Y-%m")
    assert opened(unplanned, next_month)["attendance"]["month"] == this_month.strftime("%Y-%m")
    assert opened(unplanned, after) == invalid

    for fields in ({}, {"date": "2026-02-30"}, {"date": "20261005"}, {"date": 5}):
        assert ask(conn, login, "day", **fields) == invalid
    for month in ("2026-13", "2026-1", None):
        assert ask(conn, login, "month", month=month) == invalid
        assert ask(conn, login, "person", employeeId=planned, month=month) == invalid
    for unit in ("x", -1, 1.5, "99999999999"):
        assert day_of(conn, login, today, unitId=unit) == NOT_FOUND_UNIT
        assert ask(conn, login, "person", employeeId=unit, month="2026-10") == NOT_FOUND_PERSON
    assert ask(conn, login, "year") == {"status": 400, "error": "無法讀取單位出勤。"}


def test_long_leave_comes_with_the_person(isolated_db):
    conn = isolated_db
    ward, people, login = ward_with_manager(conn)
    person = ward.person()
    ward.day_shift(ward.person(), PAST)
    case = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, submitted_at,
          closed_at)
        VALUES ('leave', %s, %s, 'employee', 'approved', now(), now()) RETURNING case_id
    """, (person, ward.unit)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason, by_day)
        VALUES (%s, %s, 'maternity', %s, %s, 0, '[]', '合成原因', true)
    """, (case, person, at(PAST, 0), at(PAST, 24 * 5)))
    found = {item["employeeId"]: item for item in day_of(conn, login)["people"]}[person]
    assert found["longLeaves"] == [
        {"employeeId": person, "first": PAST.isoformat(), "last": PAST.isoformat(), "type": "maternity"}]
    assert "合成原因" not in str(ask(conn, login, "person", employeeId=person, month="2026-10"))


def test_the_identity_switch_uses_the_persons_access_and_scope(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    admin = make_admin(conn)
    Ward(conn).day_shift(people["employee"], PAST)
    login, token = sign_in(conn, admin), token_hash()

    def switch(action, switch_token, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, switch_token, Jsonb({"action": action, **fields}))).fetchone()[0]

    def switched(view, **fields):
        return check(conn, "hr.admin_identity_switch_request(%s, %s, %s, 25, false)", login, token,
                     Jsonb({"action": "unitAttendance", "view": view, **fields}))

    assert switch("start", token, employeeId=people["unit"])["person"]["employeeId"] == people["unit"]
    assert switched("access") == {"allowed": True}
    own = sign_in(conn, people["unit"])
    assert switched("day", date=PAST.isoformat()) == day_of(conn, own)
    assert switched("day", date=PAST.isoformat(), unitId=top) == NOT_FOUND_UNIT
    month = PAST.strftime("%Y-%m")
    assert switched("month", month=month) == ask(conn, own, "month", month=month)
    assert admin in ids(day_of(conn, login))

    token = token_hash()
    assert switch("start", token, employeeId=people["employee"])["person"]["employeeId"] == people["employee"]
    assert switched("access") == {"allowed": False}
    assert switched("day", date=PAST.isoformat()) == FORBIDDEN
    assert switch("stop", None)["ended"]
    assert switched("access")["status"] == 409
    assert conn.execute("SELECT count(*) FROM hr.admin_identity_switch_action").fetchone() == (0,)


def test_only_the_web_may_call_the_entry(isolated_db):
    conn = isolated_db
    functions = conn.execute("""
        SELECT p.proname, p.provolatile, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s)
          AND p.proname IN ('unit_attendance_scope', 'unit_attendance', 'my_unit_attendance')
        GROUP BY p.proname, p.provolatile, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert functions == [
        ("my_unit_attendance", "s", True, "hr", ["hr_web_pilot"] if pilot else []),
        ("unit_attendance", "s", False, "hr", []),
        ("unit_attendance_scope", "s", False, "hr", []),
    ]
    assert conn.execute("SELECT feature_key, default_levels, allow_grant FROM hr.access_feature ORDER BY sort_order"
                        ).fetchall() == [
        ("employee_maintenance", ["executive", "department", "admin"], True),
        ("hospital_calendar", ["executive", "department", "admin"], True),
        ("org_chart_export", ["executive", "department", "admin"], True),
        ("unit_attendance", ["unit", "department", "executive", "admin"], True),
        ("monthly_report", ["executive", "admin"], True),
    ]
