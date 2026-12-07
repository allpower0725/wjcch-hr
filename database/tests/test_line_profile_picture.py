"""Exercise LINE profile pictures recorded from verified sign-ins, with synthetic identities in wjcch_db_test."""

from datetime import date
from hashlib import sha256
import os
from pathlib import Path
import sys
from uuid import uuid4

from psycopg.errors import CheckViolation
from psycopg.types.json import Jsonb
import pytest

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


BIRTH_DATE = date(1990, 1, 2)
PROVIDER = "line-picture-fixture"
PILOT = "2005826039"
PICTURE = "https://profile.line-scdn.net/0hSyntheticPicture_One-A"
NEWER = "https://profile.line-scdn.net/0hSyntheticPicture_Two-B"
WEB_ROLES = ("anon", "authenticated", "service_role", "hr_collector", "hr_line_web_test", "hr_line_web_tunnel", "hr_web_pilot")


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
        "INSERT INTO hr.department(name) VALUES (%s) RETURNING department_id", (f"Synthetic picture {suffix}",),
    ).fetchone()[0]
    # Z0 matches the column format while staying outside real ID category codes.
    national_id = f"Z0{fixture_id.int % 100_000_000:08d}"
    employee = conn.execute("""
        INSERT INTO hr.employee(employee_no, name, national_id, birth_date, department_id)
        VALUES (%s, 'Synthetic picture employee', %s, %s, %s) RETURNING employee_id
    """, (f"LP{suffix}", national_id, BIRTH_DATE, department)).fetchone()[0]
    return employee, national_id


def begin(conn, subject, token, provider=PROVIDER):
    return conn.execute("SELECT outcome FROM hr.begin_line_login(%s, %s, %s)", (provider, subject, token)).fetchone()[0]


def bind(conn, national_id, subject, picture=None):
    pending, login = token_hash(), token_hash()
    assert begin(conn, subject, pending) == "binding_required"
    if picture is not None:
        assert record(conn, pending, picture) is True
    assert conn.execute("SELECT outcome FROM hr.verify_line_employee(%s, %s, %s)", (pending, national_id, BIRTH_DATE)).fetchone()[0] == "matched"
    assert conn.execute("SELECT hr.confirm_line_binding(%s, %s)", (pending, login)).fetchone()[0] == "authenticated"
    return login


def record(conn, token, picture):
    return conn.execute("SELECT hr.record_line_picture(%s, %s)", (token, picture)).fetchone()[0]


def stored(conn, employee):
    return conn.execute("""
        SELECT picture_url, picture_checked_at IS NOT NULL FROM hr.employee_line_binding
        WHERE employee_id = %s AND revoked_at IS NULL
    """, (employee,)).fetchone()


def test_sign_in_refreshes_and_clears_picture(isolated_db):
    conn = isolated_db
    employee, national_id = synthetic_employee(conn)
    subject = f"U{uuid4().hex}"
    bind(conn, national_id, subject)
    assert stored(conn, employee) == (None, False)

    login = token_hash()
    assert begin(conn, subject, login) == "authenticated"
    assert record(conn, login, PICTURE) is True
    assert stored(conn, employee) == (PICTURE, True)

    # Each later sign-in replaces the picture, and a LINE account without one clears it.
    login = token_hash()
    assert begin(conn, subject, login) == "authenticated"
    assert record(conn, login, NEWER) is True
    assert stored(conn, employee) == (NEWER, True)
    assert record(conn, login, None) is True
    assert stored(conn, employee) == (None, True)

    # An expired sign-in cannot change it.
    assert record(conn, login, PICTURE) is True
    conn.execute("""
        UPDATE hr.line_login_session SET created_at = clock_timestamp() - interval '5 hours',
          expires_at = clock_timestamp() - interval '1 hour' WHERE token_hash = %s
    """, (login,))
    assert record(conn, login, NEWER) is False
    assert stored(conn, employee) == (PICTURE, True)


def test_first_binding_carries_picture(isolated_db):
    conn = isolated_db
    employee, national_id = synthetic_employee(conn)
    login = bind(conn, national_id, f"U{uuid4().hex}", PICTURE)
    assert stored(conn, employee) == (PICTURE, True)
    # The picture moves to the binding; the signed-in session keeps none of its own.
    assert conn.execute("SELECT picture_url FROM hr.line_login_session WHERE token_hash = %s", (login,)).fetchone() == (None,)

    # The cloud LINE channel records the picture during enrollment the same way.
    other, other_id = synthetic_employee(conn)
    pending, cloud_login = token_hash(), token_hash()
    assert conn.execute("SELECT outcome FROM hr.line_web_pilot_begin(%s, %s)", (f"U{uuid4().hex}", pending)).fetchone() == (
        "binding_required",
    )
    assert conn.execute("SELECT hr.line_web_pilot_picture(%s, %s)", (pending, NEWER)).fetchone() == (True,)
    assert conn.execute(
        "SELECT outcome FROM hr.line_web_pilot_match(%s, %s, %s)", (pending, other_id, BIRTH_DATE),
    ).fetchone() == ("matched",)
    assert conn.execute("SELECT hr.line_web_pilot_confirm(%s, %s)", (pending, cloud_login)).fetchone() == ("authenticated",)
    assert stored(conn, other) == (NEWER, True)
    assert conn.execute("SELECT hr.line_web_pilot_picture(%s, %s)", (cloud_login, None)).fetchone() == (True,)
    assert stored(conn, other) == (None, True)


def test_revoke_clears_picture(isolated_db):
    conn = isolated_db
    admin, _ = synthetic_employee(conn)
    conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (admin,))
    admin_login = bind(conn, conn.execute("SELECT national_id FROM hr.employee WHERE employee_id = %s", (admin,)).fetchone()[0],
        f"U{uuid4().hex}")
    employee, national_id = synthetic_employee(conn)
    login = bind(conn, national_id, f"U{uuid4().hex}", PICTURE)
    binding = conn.execute(
        "SELECT binding_id FROM hr.employee_line_binding WHERE employee_id = %s AND revoked_at IS NULL", (employee,),
    ).fetchone()[0]

    result = conn.execute(
        "SELECT hr.admin_line_binding_revoke(%s, %s)", (admin_login, Jsonb({"bindingId": str(binding), "reason": "device_change"})),
    ).fetchone()[0]
    assert "status" not in result
    assert conn.execute(
        "SELECT picture_url, picture_checked_at FROM hr.employee_line_binding WHERE binding_id = %s", (binding,),
    ).fetchone() == (None, None)
    assert record(conn, login, NEWER) is False
    with pytest.raises(CheckViolation):
        with conn.transaction():
            conn.execute("UPDATE hr.employee_line_binding SET picture_url = %s, picture_checked_at = clock_timestamp() "
                "WHERE binding_id = %s", (PICTURE, binding))


def test_rejects_other_urls_and_unknown_sessions(isolated_db):
    conn = isolated_db
    employee, national_id = synthetic_employee(conn)
    login = bind(conn, national_id, f"U{uuid4().hex}", PICTURE)
    for url in (
        "", "https://example.com/0hPicture", "http://profile.line-scdn.net/0hPicture",
        "https://profile.line-scdn.net/0hPicture?size=large", "https://profile.line-scdn.net/0hPicture#x",
        "https://profile.line-scdn.net.example.com/0hPicture", "https://profile.line-scdn.net/../0hPicture",
        "https://profile.line-scdn.net/", "https://profile.line-scdn.net/" + "a" * 501,
    ):
        assert record(conn, login, url) is False, url
    assert stored(conn, employee) == (PICTURE, True)
    assert record(conn, token_hash(), PICTURE) is False

    for statement, values in (
        ("UPDATE hr.employee_line_binding SET picture_url = %s WHERE employee_id = %s AND revoked_at IS NULL",
            ("https://example.com/0hPicture", employee)),
        ("UPDATE hr.line_login_session SET picture_url = %s WHERE token_hash = %s", (PICTURE, login)),
        ("UPDATE hr.employee_line_binding SET picture_checked_at = NULL WHERE employee_id = %s AND revoked_at IS NULL",
            (employee,)),
    ):
        with pytest.raises(CheckViolation):
            with conn.transaction():
                conn.execute(statement, values)


def test_pilot_picture_only_for_pilot_channel(isolated_db):
    conn = isolated_db
    employee, national_id = synthetic_employee(conn)
    login = bind(conn, national_id, f"U{uuid4().hex}", PICTURE)
    pending = token_hash()
    assert begin(conn, f"U{uuid4().hex}", pending) == "binding_required"
    assert conn.execute("SELECT hr.line_web_pilot_picture(%s, %s)", (login, NEWER)).fetchone() == (False,)
    assert conn.execute("SELECT hr.line_web_pilot_picture(%s, %s)", (pending, NEWER)).fetchone() == (False,)
    assert stored(conn, employee) == (PICTURE, True)
    assert conn.execute("SELECT picture_url FROM hr.line_login_session WHERE token_hash = %s", (pending,)).fetchone() == (None,)


def test_picture_functions_are_private(isolated_db):
    conn = isolated_db
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname) FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s)
          AND p.proname IN ('record_line_picture', 'line_binding_clear_picture', 'line_web_pilot_picture', 'confirm_line_binding')
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert functions == [
        ("confirm_line_binding", False, "hr", []),
        ("line_binding_clear_picture", False, "hr", []),
        ("line_web_pilot_picture", True, "hr", ["hr_web_pilot"] if pilot else []),
        ("record_line_picture", False, "hr", []),
    ]
    assert conn.execute("""
        SELECT bool_and(NOT has_column_privilege(r.rolname, c.table_name, c.column_name, 'SELECT,UPDATE'))
        FROM pg_roles AS r CROSS JOIN (VALUES ('hr.employee_line_binding', 'picture_url'),
          ('hr.employee_line_binding', 'picture_checked_at'), ('hr.line_login_session', 'picture_url')) AS c(table_name, column_name)
        WHERE r.rolname = ANY(%s)
    """, (list(WEB_ROLES),)).fetchone()[0] is True
