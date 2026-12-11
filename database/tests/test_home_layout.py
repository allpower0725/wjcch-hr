"""Exercise 首頁排序: a signed-in employee saves and reads their own order of the home page cards, with synthetic staff."""

from test_employee_maintenance import WEB_ROLES, isolated_db, sign_in, staff, token_hash

SIGNED_OUT = {"status": 401, "error": "請重新登入。"}
INVALID = {"status": 422, "error": "首頁順序的格式有誤。"}


def layout(conn, login):
    return conn.execute("SELECT hr.my_home_layout(%s)", (login,)).fetchone()[0]


def save(conn, login, section, slugs):
    return conn.execute("SELECT hr.my_home_layout_save(%s, %s, %s)", (login, section, slugs)).fetchone()[0]


def test_layout_requires_sign_in(isolated_db):
    login = token_hash()
    assert layout(isolated_db, login) == SIGNED_OUT
    assert save(isolated_db, login, "personal", ["profile"]) == SIGNED_OUT


def test_layout_saves_each_section_for_the_person_signed_in(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    login = sign_in(conn, people["employee"])
    assert layout(conn, login) == {"layout": {}}

    assert save(conn, login, "personal", ["calendar", "profile", "attendance"]) == {"saved": True}
    assert save(conn, login, "management", ["admin/line-bindings", "approvals"]) == {"saved": True}
    assert layout(conn, login) == {"layout": {
        "personal": ["calendar", "profile", "attendance"], "management": ["admin/line-bindings", "approvals"]}}

    assert save(conn, login, "personal", ["profile", "calendar"]) == {"saved": True}
    assert layout(conn, login)["layout"]["personal"] == ["profile", "calendar"]

    # Someone else starts from nothing and never sees this order.
    assert layout(conn, sign_in(conn, people["unit"])) == {"layout": {}}


def test_saving_the_same_order_writes_nothing(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    person = people["employee"]
    login = sign_in(conn, person)
    save(conn, login, "personal", ["profile", "calendar"])
    conn.execute("UPDATE hr.home_layout SET updated_at = timestamptz '2026-01-01 00:00+08' WHERE employee_id = %s",
                 (person,))

    save(conn, login, "personal", ["profile", "calendar"])
    assert conn.execute("SELECT updated_at = timestamptz '2026-01-01 00:00+08' FROM hr.home_layout WHERE employee_id = %s",
                        (person,)).fetchone()[0]
    save(conn, login, "personal", ["calendar", "profile"])
    assert not conn.execute("SELECT updated_at = timestamptz '2026-01-01 00:00+08' FROM hr.home_layout WHERE employee_id = %s",
                            (person,)).fetchone()[0]


def test_layout_rejects_malformed_orders(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    login = sign_in(conn, people["employee"])
    for section, slugs in [
        ("admin", ["profile"]), (None, ["profile"]), ("personal", None), ("personal", []),
        ("personal", ["profile", None]), ("personal", ["profile", "profile"]), ("personal", ["Profile"]),
        ("personal", ["admin//shift"]), ("personal", ["/profile"]), ("personal", ["profile-"]),
        ("personal", ["profile; drop"]), ("personal", ["a" * 65]), ("personal", [f"f{n}" for n in range(31)]),
    ]:
        assert save(conn, login, section, slugs) == INVALID, (section, slugs)
    assert save(conn, login, "personal", ["a" * 64, "admin/data-initialization"]) == {"saved": True}
    assert save(conn, login, "management", [f"f{n}" for n in range(30)]) == {"saved": True}


def test_layout_closes_after_resigning(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    person = people["employee"]
    login = sign_in(conn, person)
    save(conn, login, "personal", ["profile"])
    conn.execute("""
        UPDATE hr.employee SET employment_status = 'resigned', resign_date = DATE '2026-01-31' WHERE employee_id = %s
    """, (person,))
    assert layout(conn, login) == SIGNED_OUT
    assert save(conn, login, "personal", ["calendar"]) == SIGNED_OUT


def test_layout_objects_are_private(isolated_db):
    conn = isolated_db
    rows = conn.execute("""
        SELECT p.proname, p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND p.proname IN ('my_home_layout', 'my_home_layout_save') AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.provolatile, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    assert rows == [("my_home_layout", True, "s", "hr", granted), ("my_home_layout_save", True, "v", "hr", granted)]
    assert not conn.execute("""
        SELECT has_function_privilege('public', 'hr.my_home_layout(bytea)', 'EXECUTE')
          OR has_function_privilege('public', 'hr.my_home_layout_save(bytea, text, text[])', 'EXECUTE')
    """).fetchone()[0]
    # The table is reached only through the two functions.
    assert conn.execute("""
        SELECT c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname) FILTER (WHERE
            has_table_privilege(r.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')),
            '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid = 'hr.home_layout'::regclass AND r.rolname = ANY(%s)
        GROUP BY c.relrowsecurity, c.relowner
    """, (list(WEB_ROLES),)).fetchone() == (True, "hr", [])
