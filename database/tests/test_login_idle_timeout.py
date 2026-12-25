"""Exercise 閒置登出 with synthetic identities in wjcch_db_test."""

from hashlib import sha256
import os
from pathlib import Path
import sys
from uuid import uuid4

from psycopg.types.json import Jsonb
import pytest

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


PROVIDER = "idle-timeout-fixture"
IDLE = 30 * 60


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


def synthetic_employee(conn):
    fixture_id = uuid4()
    suffix = fixture_id.hex[:8].upper()
    department = conn.execute(
        "INSERT INTO hr.department(name) VALUES (%s) RETURNING department_id", (f"Synthetic idle {suffix}",),
    ).fetchone()[0]
    return conn.execute("""
        INSERT INTO hr.employee(employee_no, name, national_id, department_id)
        VALUES (%s, 'Synthetic idle employee', %s, %s) RETURNING employee_id, employee_no
    """, (f"LI{suffix}", f"Z0{fixture_id.int % 100_000_000:08d}", department)).fetchone()


def sign_in(conn, employee):
    subject, login = f"U{uuid4().hex}", token_hash()
    conn.execute("INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id) VALUES (%s, %s, %s)",
                 (employee, PROVIDER, subject))
    assert conn.execute("SELECT outcome FROM hr.begin_line_login(%s, %s, %s)", (PROVIDER, subject, login)).fetchone()[0] == "authenticated"
    return login


def idle_for(conn, login, seconds):
    conn.execute("UPDATE hr.line_login_session SET last_contact_at = clock_timestamp() - make_interval(secs => %s) WHERE token_hash = %s",
                 (seconds, login))


def signed_in(conn, login):
    row = conn.execute("SELECT employee_id FROM hr.line_login_identity(%s)", (login,)).fetchone()
    return row and row[0]


def contact(conn, login):
    return conn.execute("SELECT hr.login_contact(%s)", (login,)).fetchone()[0]


def time_left(conn, login):
    return conn.execute("SELECT * FROM hr.login_time_left(%s)", (login,)).fetchone()


def test_sign_in_ends_after_thirty_minutes_without_contact(isolated_db):
    conn = isolated_db
    employee, number = synthetic_employee(conn)
    login = sign_in(conn, employee)
    left = time_left(conn, login)
    assert left[0] == number and IDLE - 5 <= left[1] <= IDLE and 4 * 3600 - 5 <= left[2] <= 4 * 3600

    idle_for(conn, login, IDLE - 5)
    assert signed_in(conn, login) == employee
    assert 0 < time_left(conn, login)[1] <= 5
    # Asking how long is left is not a contact.
    assert time_left(conn, login)[1] <= 5

    idle_for(conn, login, IDLE + 1)
    assert signed_in(conn, login) is None
    assert time_left(conn, login) is None
    assert contact(conn, login) is False
    assert signed_in(conn, login) is None


def test_contact_restarts_the_idle_time_but_not_the_four_hours(isolated_db):
    conn = isolated_db
    employee, _ = synthetic_employee(conn)
    login = sign_in(conn, employee)
    conn.execute("""
        UPDATE hr.line_login_session SET created_at = clock_timestamp() - interval '3 hours 59 minutes',
          expires_at = clock_timestamp() + interval '1 minute' WHERE token_hash = %s
    """, (login,))
    idle_for(conn, login, IDLE - 5)
    assert contact(conn, login) is True
    _, idle, session = time_left(conn, login)
    assert IDLE - 5 <= idle <= IDLE and 0 < session <= 60

    conn.execute("UPDATE hr.line_login_session SET expires_at = clock_timestamp() - interval '1 second' WHERE token_hash = %s", (login,))
    assert contact(conn, login) is False
    assert signed_in(conn, login) is None


def test_contact_needs_a_current_binding_and_leaves_other_sign_ins_alone(isolated_db):
    conn = isolated_db
    employee, _ = synthetic_employee(conn)
    other, _ = synthetic_employee(conn)
    login, second = sign_in(conn, employee), sign_in(conn, other)
    idle_for(conn, second, 600)
    assert contact(conn, login) is True
    assert time_left(conn, second)[1] <= IDLE - 600
    assert contact(conn, token_hash()) is False

    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (employee,))
    assert contact(conn, login) is False
    assert time_left(conn, login) is None


def test_pending_binding_has_no_idle_time(isolated_db):
    conn = isolated_db
    pending = token_hash()
    assert conn.execute("SELECT outcome FROM hr.begin_line_login(%s, %s, %s)",
                        (PROVIDER, f"U{uuid4().hex}", pending)).fetchone()[0] == "binding_required"
    assert contact(conn, pending) is False
    assert time_left(conn, pending) is None


def test_idle_sign_in_ends_every_page_and_the_identity_switch(isolated_db):
    conn = isolated_db
    admin, _ = synthetic_employee(conn)
    target, _ = synthetic_employee(conn)
    login, switch = sign_in(conn, admin), token_hash()
    conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (admin,))

    def ask(request, token=switch):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 20, false)", (login, token, Jsonb(request))).fetchone()[0]

    assert "switchId" in ask({"action": "start", "employeeId": target})
    assert "switchId" in ask({"action": "status"})
    idle_for(conn, login, IDLE + 1)
    assert ask({"action": "status"})["status"] == 401
    assert ask({"action": "start", "employeeId": target}, token_hash())["status"] == 401
    assert conn.execute("SELECT hr.my_profile(%s)", (login,)).fetchone()[0]["status"] == 401


def test_only_the_web_role_may_ask(isolated_db):
    conn = isolated_db
    rows = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          (SELECT array_agg(r.rolname::text ORDER BY r.rolname) FROM pg_roles AS r
            WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_web_pilot')
              AND has_function_privilege(r.rolname, p.oid, 'EXECUTE'))
        FROM pg_proc AS p WHERE p.pronamespace = 'hr'::regnamespace AND p.proname IN ('login_contact', 'login_time_left')
        ORDER BY p.proname
    """).fetchall()
    assert [row[:3] for row in rows] == [("login_contact", True, "hr"), ("login_time_left", True, "hr")]
    assert all(set(row[3] or []) <= {"hr_web_pilot"} for row in rows)
