"""Exercise 組織架構: anyone signed in reads the unit tree, current managers and people in service, with synthetic staff."""

from uuid import uuid4

from test_employee_maintenance import (WEB_ROLES, assign, department, employee, isolated_db, make_admin, sign_in,
                                       staff, token_hash)

SIGNED_OUT = {"status": 401, "error": "請重新登入。"}
PERSON_KEYS = {"id", "name", "unitId", "title", "duty", "ext", "onLeave"}


def chart(conn, login):
    return conn.execute("SELECT hr.org_chart(%s)", (login,)).fetchone()[0]


def job_title(conn, order):
    return conn.execute("INSERT INTO hr.job_title(name, sort_order) VALUES (%s, %s) RETURNING job_title_id",
                        (f"Title {uuid4().hex[:8]}", order)).fetchone()[0]


def job_duty(conn):
    return conn.execute("INSERT INTO hr.job_duty(name) VALUES (%s) RETURNING job_duty_id",
                        (f"Duty {uuid4().hex[:8]}",)).fetchone()[0]


def test_chart_requires_sign_in(isolated_db):
    assert chart(isolated_db, token_hash()) == SIGNED_OUT


def test_chart_lists_active_units_as_a_tree(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    sub = department(conn, unit, "sub")
    early = department(conn, top, "early")
    conn.execute("UPDATE hr.department SET sort_order = -1 WHERE department_id = %s", (early,))
    closed = department(conn, top, "closed")
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = DATE '2026-01-01' WHERE department_id = %s",
                 (closed,))

    body = chart(conn, sign_in(conn, people["employee"]))
    assert set(body) == {"today", "canExport", "units", "managers", "people"}
    units = {u["id"]: u for u in body["units"]}
    assert (units[1]["parentId"], units[1]["depth"]) == (None, 0)
    assert (units[top]["parentId"], units[top]["depth"]) == (1, 1)
    assert (units[unit]["parentId"], units[unit]["depth"]) == (top, 2)
    assert (units[sub]["parentId"], units[sub]["depth"]) == (unit, 3)
    assert closed not in units
    order = [u["id"] for u in body["units"]]
    # Parents come before their children, and siblings follow their sort order.
    assert order.index(1) < order.index(top) < order.index(early) < order.index(unit) < order.index(sub)


def test_chart_shows_current_managers_only(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    deputy = employee(conn, unit)
    acting = employee(conn, top)
    ended = employee(conn, unit)
    future = employee(conn, unit)
    resigned = employee(conn, unit, employment_status="resigned", resign_date="2026-01-31")
    assign(conn, unit, deputy, "deputy")
    conn.execute("UPDATE hr.department_manager SET end_date = DATE '2000-01-31', start_date = DATE '2000-01-01' "
                 "WHERE department_id = %s AND employee_id = %s", (top, people["department"]))
    assign(conn, top, acting, "acting")
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role, start_date, end_date) "
                 "VALUES (%s, %s, 'deputy', DATE '2000-01-01', DATE '2000-12-31')", (unit, ended))
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role, start_date) "
                 "VALUES (%s, %s, 'deputy', DATE '2999-01-01')", (unit, future))
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, 'deputy')",
                 (unit, resigned))

    managers = [m for m in chart(conn, sign_in(conn, people["employee"]))["managers"] if m["unitId"] in (top, unit)]
    assert managers == sorted(managers, key=lambda m: m["unitId"])
    by_unit = {u: [(m["personId"], m["role"]) for m in managers if m["unitId"] == u] for u in (top, unit)}
    assert by_unit[top] == [(acting, "acting")]
    assert by_unit[unit] == [(people["unit"], "head"), (deputy, "deputy")]


def test_chart_lists_people_in_service_with_directory_fields_only(isolated_db):
    conn = isolated_db
    people, _top, unit = staff(conn)
    senior, junior = job_title(conn, 1), job_title(conn, 9)
    duty = job_duty(conn)
    nurse = employee(conn, unit, job_title_id=junior, job_duty_id=duty, phone_ext=" 123 ")
    lead = employee(conn, unit, job_title_id=senior, phone_ext="  ")
    away = employee(conn, unit, employment_status="on_leave")
    gone = employee(conn, unit, employment_status="resigned", resign_date="2026-01-31")

    rows = [p for p in chart(conn, sign_in(conn, people["employee"]))["people"] if p["unitId"] == unit]
    assert all(set(p) == PERSON_KEYS for p in rows)
    ids = [p["id"] for p in rows]
    assert gone not in ids
    # The unit's own head first, then by job title order.
    assert ids[0] == people["unit"]
    assert ids.index(lead) < ids.index(nurse)
    found = {p["id"]: p for p in rows}
    titles = dict(conn.execute("SELECT job_title_id, name FROM hr.job_title WHERE job_title_id = ANY(%s)",
                               ([senior, junior],)).fetchall())
    duty_name = conn.execute("SELECT name FROM hr.job_duty WHERE job_duty_id = %s", (duty,)).fetchone()[0]
    assert (found[nurse]["title"], found[nurse]["duty"], found[nurse]["ext"]) == (titles[junior], duty_name, "123")
    assert (found[lead]["title"], found[lead]["ext"]) == (titles[senior], None)
    assert (found[away]["onLeave"], found[nurse]["onLeave"]) == (True, False)


def test_hospital_level_keeps_job_title_order(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    top_level = department(conn, None, "root")
    suffix = uuid4().hex[:6].upper()
    first = employee(conn, top_level, employee_no=f"OA{suffix}")
    second = employee(conn, top_level, employee_no=f"OB{suffix}")
    assign(conn, top_level, second)

    body = chart(conn, sign_in(conn, people["employee"]))
    assert [p["id"] for p in body["people"] if p["unitId"] == top_level] == [first, second]
    assert [m["personId"] for m in body["managers"] if m["unitId"] == top_level] == [second]


def test_export_follows_feature_access(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    logins = {}

    def can(person):
        if person not in logins:
            logins[person] = sign_in(conn, person)
        return chart(conn, logins[person])["canExport"]

    assert not can(people["employee"])
    assert not can(people["unit"])
    assert can(people["department"])
    assert can(people["executive"])
    admin = make_admin(conn)
    assert can(admin)

    granted = people["employee"]
    grant_id = conn.execute("""
        INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
        VALUES ('org_chart_export', %s, %s, 'synthetic grant') RETURNING grant_id
    """, (granted, admin)).fetchone()[0]
    assert can(granted)
    conn.execute("""
        UPDATE hr.access_feature_grant SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s,
          revoke_note = 'synthetic revoke' WHERE grant_id = %s
    """, (admin, grant_id))
    assert not can(granted)


def test_chart_closes_after_resigning(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    person = people["employee"]
    login = sign_in(conn, person)
    assert "units" in chart(conn, login)
    conn.execute("""
        UPDATE hr.employee SET employment_status = 'resigned', resign_date = DATE '2026-01-31' WHERE employee_id = %s
    """, (person,))
    assert chart(conn, login) == SIGNED_OUT


def test_chart_objects_are_private(isolated_db):
    conn = isolated_db
    rows = conn.execute("""
        SELECT p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.oid = 'hr.org_chart(bytea)'::regprocedure AND r.rolname = ANY(%s)
        GROUP BY p.prosecdef, p.provolatile, p.proowner
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert rows == [(True, "s", "hr", ["hr_web_pilot"] if pilot else [])]
    assert not conn.execute("SELECT has_function_privilege('public', 'hr.org_chart(bytea)', 'EXECUTE')").fetchone()[0]
    assert conn.execute("""
        SELECT title, default_levels, allow_grant, sort_order FROM hr.access_feature WHERE feature_key = 'org_chart_export'
    """).fetchone() == ("組織架構輸出", ["executive", "department", "admin"], True, 30)
