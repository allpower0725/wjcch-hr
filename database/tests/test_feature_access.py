"""Exercise feature access levels and individual grants with synthetic staff in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import os
from pathlib import Path
import sys
from threading import Barrier
from uuid import uuid4

from psycopg.types.json import Jsonb
import pytest

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


FEATURE = "employee_maintenance"
PILOT_PROVIDER = "2005826039"
WEB_ROLES = ("hr_collector", "hr_line_web_test", "hr_line_web_tunnel", "hr_web_pilot", "anon", "authenticated",
             "service_role")


def token_hash():
    return sha256(uuid4().bytes).digest()


@pytest.fixture
def isolated_db():
    if os.environ.get("HR_INTEGRATION") != "1":
        pytest.skip("Explicit isolated PostgreSQL opt-in required")
    with connection("test") as conn:
        assert conn.execute("SELECT current_database()").fetchone()[0] == "wjcch_db_test"
        yield conn
        conn.rollback()


def hospital(conn):
    conn.execute("""
        INSERT INTO hr.department(department_id, name) OVERRIDING SYSTEM VALUE
        VALUES (1, 'Synthetic hospital') ON CONFLICT (department_id) DO NOTHING
    """)
    return 1


def department(conn, parent):
    return conn.execute(
        "INSERT INTO hr.department(name, parent_id) VALUES (%s, %s) RETURNING department_id",
        (f"Synthetic access {uuid4().hex[:8]}", parent),
    ).fetchone()[0]


def employee(conn, unit):
    suffix = uuid4().hex[:8].upper()
    return conn.execute("""
        INSERT INTO hr.employee(employee_no, name, department_id) VALUES (%s, %s, %s) RETURNING employee_id
    """, (f"FA{suffix}", f"Access {suffix}", unit)).fetchone()[0]


def assign(conn, unit, person, role="head"):
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, %s)",
                 (unit, person, role))


def set_status(conn, person, status):
    conn.execute("""
        UPDATE hr.employee SET employment_status = %s, resign_date = CASE WHEN %s = 'resigned' THEN CURRENT_DATE END
        WHERE employee_id = %s
    """, (status, status, person))


def sign_in(conn, person, provider="feature-access-fixture"):
    binding = conn.execute("""
        INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id)
        VALUES (%s, %s, %s) RETURNING binding_id
    """, (person, provider, f"U{uuid4().hex}")).fetchone()[0]
    login = token_hash()
    conn.execute("""
        INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id)
        VALUES (%s, clock_timestamp() - interval '5 minutes', clock_timestamp() + interval '20 minutes', %s)
    """, (login, binding))
    return login


def make_admin(conn):
    person = employee(conn, department(conn, None))
    conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (person,))
    return person, sign_in(conn, person)


def staff(conn):
    """A hospital, one first-level department and one unit below it, each with a manager, plus a plain employee."""
    hospital(conn)
    top = department(conn, 1)
    unit = department(conn, top)
    people = {
        "executive": employee(conn, 1),
        "department": employee(conn, top),
        "unit": employee(conn, unit),
        "employee": employee(conn, unit),
    }
    assign(conn, 1, people["executive"], "deputy")
    assign(conn, top, people["department"])
    assign(conn, unit, people["unit"])
    return people, top, unit


def levels(conn, person):
    return conn.execute("SELECT hr.access_levels(%s)", (person,)).fetchone()[0]


def allowed(conn, person, feature=FEATURE):
    return conn.execute("SELECT hr.access_feature_allowed(%s, %s)", (person, feature)).fetchone()[0]


def overview(conn, login):
    return conn.execute("SELECT hr.admin_access_features(%s)", (login,)).fetchone()[0]


def change(conn, login, **request):
    return conn.execute("SELECT hr.admin_access_feature_change(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def feature(result, key=FEATURE):
    return next(item for item in result["features"] if item["key"] == key)


def grant_rows(conn, person):
    return conn.execute("SELECT count(*) FROM hr.access_feature_grant WHERE employee_id = %s", (person,)).fetchone()[0]


def test_levels_follow_current_assignments(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    assert levels(conn, people["executive"]) == ["executive"]
    assert levels(conn, people["department"]) == ["department"]
    assert levels(conn, people["unit"]) == ["unit"]
    assert levels(conn, people["employee"]) == []

    second = department(conn, 1)
    acting = employee(conn, second)
    assign(conn, second, acting, "acting")
    assert levels(conn, acting) == ["department"]

    # Only the hospital counts deputies; a deputy elsewhere is not a manager.
    deputy = employee(conn, top)
    assign(conn, top, deputy, "deputy")
    assert levels(conn, deputy) == []

    admin, _ = make_admin(conn)
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (unit, admin))
    assign(conn, second, admin, "deputy")
    assert levels(conn, admin) == ["admin"]
    conn.execute("UPDATE hr.department_manager SET end_date = CURRENT_DATE - 1 WHERE employee_id = %s", (acting,))
    assign(conn, second, admin, "acting")
    assert levels(conn, admin) == ["admin", "department"]

    conn.execute("UPDATE hr.department_manager SET end_date = CURRENT_DATE - 1 WHERE employee_id = %s",
                 (people["department"],))
    assert levels(conn, people["department"]) == []
    future = employee(conn, unit)
    conn.execute("""
        INSERT INTO hr.department_manager(department_id, employee_id, role, start_date) VALUES (%s, %s, 'head', CURRENT_DATE + 1)
    """, (top, future))
    assert levels(conn, future) == []

    set_status(conn, people["executive"], "on_leave")
    assert levels(conn, people["executive"]) == []
    set_status(conn, admin, "resigned")
    assert levels(conn, admin) == []


def test_staff_role_labels(isolated_db):
    conn = isolated_db
    people, _, unit = staff(conn)
    logins = {name: sign_in(conn, person, PILOT_PROVIDER) for name, person in people.items()}
    for name, login in logins.items():
        assert conn.execute("SELECT hr.line_web_pilot_staff_role(%s)", (login,)).fetchone() == (name,)

    # A unit head keeps the same roster scope after the label change.
    workspace = conn.execute("SELECT * FROM hr.roster_web_pilot_workspace(%s, %s)", (logins["unit"], unit)).fetchone()
    assert workspace[2] == unit
    assert {person["employeeId"] for person in workspace[3]} == {people["unit"], people["employee"]}


def test_default_and_granted_access(isolated_db):
    conn = isolated_db
    people, *_ = staff(conn)
    admin, admin_login = make_admin(conn)
    plain_login = sign_in(conn, people["employee"])
    assert conn.execute("""
        SELECT title, default_levels, allow_grant FROM hr.access_feature WHERE feature_key = %s
    """, (FEATURE,)).fetchone() == ("員工資料維護", ["executive", "department", "admin"], True)

    for name in ("executive", "department"):
        assert allowed(conn, people[name]) is True
    assert allowed(conn, admin) is True
    assert allowed(conn, people["unit"]) is False
    assert allowed(conn, people["employee"]) is False
    assert allowed(conn, people["executive"], "unknown_feature") is False
    assert conn.execute("SELECT hr.login_access_features(%s)", (plain_login,)).fetchone()[0] == []

    current = feature(overview(conn, admin_login))
    members = {member["employeeId"]: member for member in current["members"]}
    assert members[people["executive"]]["levels"] == ["executive"]
    assert members[people["department"]]["levels"] == ["department"]
    assert members[admin]["levels"] == ["admin"]
    assert people["unit"] not in members and people["employee"] not in members
    assert current["defaultLevels"] == ["executive", "department", "admin"]
    assert current["allowGrant"] is True

    result = change(conn, admin_login, action="grant", feature=FEATURE, employeeId=people["employee"], note="  院長室指定  ")
    grant = next(item for item in feature(result)["grants"] if item["employee"]["employeeId"] == people["employee"])
    assert grant["note"] == "院長室指定"
    assert grant["grantedBy"]["employeeId"] == admin
    assert grant["employee"]["employment"] == "active"
    assert allowed(conn, people["employee"]) is True
    assert conn.execute("SELECT hr.login_access_features(%s)", (plain_login,)).fetchone()[0] == [FEATURE]
    listed = {person["employeeId"]: person for person in result["employees"]}
    assert listed[people["employee"]]["levels"] == []
    assert listed[people["department"]]["levels"] == ["department"]

    result = change(conn, admin_login, action="revoke", grantId=grant["grantId"], note="職務調整")
    assert all(item["grantId"] != grant["grantId"] for item in feature(result)["grants"])
    assert allowed(conn, people["employee"]) is False
    history = [event for event in feature(result)["history"] if event["employee"]["employeeId"] == people["employee"]]
    assert [(event["type"], event["note"], event["actor"]["employeeId"]) for event in history] == [
        ("revoked", "職務調整", admin), ("granted", "院長室指定", admin),
    ]

    # A revoked grant stays in history and the same person can be granted again.
    change(conn, admin_login, action="grant", feature=FEATURE, employeeId=people["employee"], note="再次指定")
    assert allowed(conn, people["employee"]) is True
    assert grant_rows(conn, people["employee"]) == 2


def test_grant_rejections(isolated_db):
    conn = isolated_db
    people, top, _ = staff(conn)
    _, admin_login = make_admin(conn)
    conn.execute("""
        INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant)
        VALUES ('synthetic_locked', '鎖定功能', '測試用', '{admin}', false)
    """)
    target = people["employee"]

    def grant(**overrides):
        request = {"action": "grant", "feature": FEATURE, "employeeId": target, "note": "測試"} | overrides
        return change(conn, admin_login, **request)

    assert grant(feature="no_such_feature")["status"] == 404
    assert grant(feature="synthetic_locked") == {"status": 422, "error": "這個功能不開放個別指定。"}
    assert grant(employeeId=999_999_999)["status"] == 404
    for bad in ("12", 1.5, -1, None):
        assert grant(employeeId=bad)["status"] == 422
    assert grant(action="remove")["status"] == 422
    for note in (None, "", "   ", "　", "字" * 201, 5):
        result = grant(note=note)
        assert (result["status"], result.get("field")) == (422, "note")
    assert grant(employeeId=people["department"]) == {
        "status": 422, "error": "這位員工已依職務可使用，不需個別指定。", "field": "employee",
    }
    on_leave = employee(conn, top)
    set_status(conn, on_leave, "on_leave")
    assert grant(employeeId=on_leave) == {"status": 422, "error": "只能指定在職員工。", "field": "employee"}
    assert grant_rows(conn, target) == 0

    assert "status" not in grant(note="字" * 200)
    assert grant()["status"] == 409
    assert grant_rows(conn, target) == 1


def test_revoke_requires_note_and_active_grant(isolated_db):
    conn = isolated_db
    people, *_ = staff(conn)
    _, admin_login = make_admin(conn)
    result = change(conn, admin_login, action="grant", feature=FEATURE, employeeId=people["unit"], note="代理")
    grant_id = next(item["grantId"] for item in feature(result)["grants"]
                    if item["employee"]["employeeId"] == people["unit"])
    assert change(conn, admin_login, action="revoke", grantId=grant_id)["field"] == "note"
    assert change(conn, admin_login, action="revoke", grantId=grant_id, note=" ")["field"] == "note"
    assert change(conn, admin_login, action="revoke", grantId=999_999_999, note="移除")["status"] == 404
    assert change(conn, admin_login, action="revoke", grantId="1", note="移除")["status"] == 422
    assert "status" not in change(conn, admin_login, action="revoke", grantId=grant_id, note="移除")
    assert change(conn, admin_login, action="revoke", grantId=grant_id, note="移除")["status"] == 409
    with pytest.raises(Exception):
        with conn.transaction():
            conn.execute("UPDATE hr.access_feature_grant SET revoke_note = NULL WHERE grant_id = %s", (grant_id,))


def test_resigned_employee_loses_access(isolated_db):
    conn = isolated_db
    people, *_ = staff(conn)
    _, admin_login = make_admin(conn)
    target = people["employee"]
    login = sign_in(conn, target)
    change(conn, admin_login, action="grant", feature=FEATURE, employeeId=target, note="指定")
    assert allowed(conn, target) is True

    set_status(conn, target, "on_leave")
    assert allowed(conn, target) is False
    assert conn.execute("SELECT hr.login_access_features(%s)", (login,)).fetchone()[0] == []

    set_status(conn, target, "resigned")
    assert allowed(conn, target) is False
    current = feature(overview(conn, admin_login))
    grant = next(item for item in current["grants"] if item["employee"]["employeeId"] == target)
    assert grant["employee"]["employment"] == "resigned"
    assert all(person["employeeId"] != target for person in overview(conn, admin_login)["employees"])


def test_non_admin_is_refused(isolated_db):
    conn = isolated_db
    people, *_ = staff(conn)
    _, admin_login = make_admin(conn)
    executive_login = sign_in(conn, people["executive"])
    change(conn, admin_login, action="grant", feature=FEATURE, employeeId=people["employee"], note="指定")
    granted_login = sign_in(conn, people["employee"])
    for login in (executive_login, granted_login):
        assert overview(conn, login) == {"status": 403, "error": "此功能限系統管理者使用。"}
        assert change(conn, login, action="grant", feature=FEATURE, employeeId=people["unit"], note="x")["status"] == 403
    assert overview(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert grant_rows(conn, people["unit"]) == 0


def test_concurrent_grants_keep_one(isolated_db):
    conn = isolated_db
    unit = department(conn, None)
    target = employee(conn, unit)
    admins = [make_admin(conn) for _ in range(2)]
    fixtures = [target] + [person for person, _ in admins]
    departments = [row[0] for row in conn.execute(
        "SELECT DISTINCT department_id FROM hr.employee WHERE employee_id = ANY(%s)", (fixtures,))]
    conn.commit()

    def run(login):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = worker.execute("SELECT hr.admin_access_feature_change(%s, %s)", (login, Jsonb({
                "action": "grant", "feature": FEATURE, "employeeId": target, "note": "同時指定",
            }))).fetchone()[0]
            worker.commit()
            return result

    barrier = Barrier(2, timeout=10)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, [login for _, login in admins]))
        assert sorted(result.get("status", 200) for result in results) == [200, 409]
        assert grant_rows(conn, target) == 1
    finally:
        conn.rollback()
        with conn.transaction():
            conn.execute("DELETE FROM hr.access_feature_grant WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("""
                DELETE FROM hr.line_login_session WHERE binding_id IN (
                    SELECT binding_id FROM hr.employee_line_binding WHERE employee_id = ANY(%s))
            """, (fixtures,))
            conn.execute("DELETE FROM hr.line_binding_event WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.employee_line_binding WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.system_admin_grant WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.employee WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.department WHERE department_id = ANY(%s)", (departments,))


def test_feature_access_storage_and_functions_are_private(isolated_db):
    conn = isolated_db
    assert conn.execute("""
        SELECT bool_and(c.relrowsecurity AND pg_get_userbyid(c.relowner) = 'hr'), count(*)
        FROM pg_class AS c WHERE c.oid IN ('hr.access_feature'::regclass, 'hr.access_feature_grant'::regclass)
    """).fetchone() == (True, 2)
    assert conn.execute("""
        SELECT bool_and(NOT has_table_privilege(r.rolname, 'hr.access_feature', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_table_privilege(r.rolname, 'hr.access_feature_grant', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_sequence_privilege(r.rolname, 'hr.access_feature_grant_grant_id_seq', 'USAGE,SELECT,UPDATE'))
        FROM pg_roles AS r WHERE r.rolname = ANY(%s)
    """, (list(WEB_ROLES),)).fetchone() in ((True,), (None,))
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s)
          AND p.proname IN ('access_levels', 'access_feature_allowed', 'login_access_features', 'admin_access_overview',
            'admin_access_features', 'admin_access_feature_change')
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    assert functions == [
        ("access_feature_allowed", False, "hr", []),
        ("access_levels", False, "hr", []),
        ("admin_access_feature_change", True, "hr", granted),
        ("admin_access_features", True, "hr", granted),
        ("admin_access_overview", False, "hr", []),
        ("login_access_features", True, "hr", granted),
    ]
