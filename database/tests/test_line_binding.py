"""Exercise employee LINE binding with synthetic identities in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from hashlib import sha256
import os
from pathlib import Path
import sys
from threading import Barrier
from uuid import uuid4

from psycopg.errors import CheckViolation
from psycopg.types.json import Jsonb
import pytest

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


BIRTH_DATE = date(1990, 1, 2)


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
        "INSERT INTO hr.department(name) VALUES (%s) RETURNING department_id", (f"Synthetic LINE {suffix}",),
    ).fetchone()[0]
    # Z0 matches the column format while staying outside real ID category codes.
    number, national_id = f"LT{suffix}", f"Z0{fixture_id.int % 100_000_000:08d}"
    employee = conn.execute("""
        INSERT INTO hr.employee(employee_no, name, national_id, birth_date, department_id)
        VALUES (%s, 'Synthetic LINE employee', %s, %s, %s) RETURNING employee_id
    """, (number, national_id, BIRTH_DATE, department)).fetchone()[0]
    return employee, number, national_id, department


def start(conn, provider, subject, token):
    return conn.execute("SELECT * FROM hr.begin_line_login(%s, %s, %s)", (provider, subject, token)).fetchone()


def verify(conn, token, national_id, birthday=BIRTH_DATE):
    return conn.execute("SELECT * FROM hr.verify_line_employee(%s, %s, %s)", (token, national_id, birthday)).fetchone()


def confirm(conn, pending, login):
    return conn.execute("SELECT hr.confirm_line_binding(%s, %s)", (pending, login)).fetchone()[0]


def logged_in(conn, token):
    return conn.execute("SELECT * FROM hr.line_login_identity(%s)", (token,)).fetchone()


def expire_window(conn, provider):
    conn.execute("""
        WITH test_time AS (SELECT clock_timestamp() - interval '16 minutes' AS started_at)
        UPDATE hr.line_binding_window
        SET started_at = test_time.started_at, expires_at = test_time.started_at + interval '15 minutes'
        FROM test_time
        WHERE provider_id = %s
    """, (provider,))


def test_shared_window_blocks_fifth_failure_and_reopens_after_deadline(isolated_db):
    conn = isolated_db
    _, _, national_id, _ = synthetic_employee(conn)
    provider = f"synthetic-{uuid4()}"
    first, second, third, fresh = (token_hash() for _ in range(4))
    status, deadline, remaining = start(conn, provider, "line", first)
    assert (status, remaining) == ("binding_required", 5)
    assert conn.execute(
        "SELECT expires_at - started_at FROM hr.line_binding_window WHERE provider_id = %s", (provider,),
    ).fetchone()[0] == timedelta(minutes=15)
    assert verify(conn, first, national_id, date(1990, 1, 3)) == ("mismatch", deadline, 4)
    assert start(conn, provider, "line", second) == ("binding_required", deadline, 4)
    assert verify(conn, second, national_id) == ("matched", deadline, 4)
    for remaining in (3, 2, 1):
        assert verify(conn, first, "synthetic-no-match") == ("mismatch", deadline, remaining)
    assert verify(conn, first, "synthetic-no-match") == ("locked", deadline, 0)
    assert start(conn, provider, "line", third) == ("locked", deadline, 0)
    assert verify(conn, second, national_id) == ("locked", deadline, 0)
    assert confirm(conn, second, token_hash()) == "locked"

    expire_window(conn, provider)
    assert confirm(conn, second, token_hash()) == "expired"
    status, new_deadline, remaining = start(conn, provider, "line", fresh)
    assert (status, remaining) == ("binding_required", 5)
    assert new_deadline > deadline
    assert verify(conn, first, national_id)[0] == "expired"
    assert verify(conn, fresh, national_id) == ("matched", new_deadline, 5)


def test_confirmation_requires_current_match_and_unexpired_window(isolated_db):
    conn = isolated_db
    employee, _, national_id, _ = synthetic_employee(conn)
    provider = f"synthetic-{uuid4()}"
    pending = token_hash()
    start(conn, provider, "line", pending)
    assert confirm(conn, pending, token_hash()) == "match_required"
    assert verify(conn, pending, national_id)[0] == "matched"
    assert verify(conn, pending, "synthetic-no-match")[0] == "mismatch"
    assert confirm(conn, pending, token_hash()) == "match_required"
    assert verify(conn, pending, national_id)[0] == "matched"
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (employee,))
    assert confirm(conn, pending, token_hash()) == "ineligible"
    assert verify(conn, pending, national_id)[0] == "mismatch"
    conn.execute("UPDATE hr.employee SET employment_status = 'active', resign_date = NULL WHERE employee_id = %s", (employee,))
    assert verify(conn, pending, national_id)[0] == "matched"
    expire_window(conn, provider)
    assert confirm(conn, pending, token_hash()) == "expired"
    assert conn.execute("SELECT count(*) FROM hr.employee_line_binding WHERE provider_id = %s", (provider,)).fetchone()[0] == 0


def test_record_without_birth_date_is_reported_and_still_counts(isolated_db):
    conn = isolated_db
    employee, _, national_id, _ = synthetic_employee(conn)
    conn.execute("UPDATE hr.employee SET birth_date = NULL WHERE employee_id = %s", (employee,))
    provider = f"synthetic-{uuid4()}"
    pending = token_hash()
    status, deadline, remaining = start(conn, provider, "line", pending)
    assert (status, remaining) == ("binding_required", 5)

    # Any birth date fails, the ID number is normalised, and the attempt uses up one of the five chances.
    assert verify(conn, pending, f" {national_id.lower()} ") == ("birth_date_missing", deadline, 4)
    assert verify(conn, pending, national_id, None) == ("birth_date_missing", deadline, 3)
    assert conn.execute(
        "SELECT matched_employee_id FROM hr.line_login_session WHERE token_hash = %s", (pending,),
    ).fetchone()[0] is None
    # Unknown ID numbers and former employees still look like an ordinary mismatch.
    assert verify(conn, pending, "synthetic-no-match") == ("mismatch", deadline, 2)
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (employee,))
    assert verify(conn, pending, national_id) == ("mismatch", deadline, 1)
    conn.execute("UPDATE hr.employee SET employment_status = 'active', resign_date = NULL WHERE employee_id = %s", (employee,))
    assert verify(conn, pending, national_id) == ("locked", deadline, 0)
    assert verify(conn, pending, national_id) == ("locked", deadline, 0)

    # The cloud enrollment function passes the outcome to the web page unchanged.
    cloud_pending = token_hash()
    assert conn.execute("SELECT outcome FROM hr.line_web_pilot_begin(%s, %s)", (f"U{uuid4().hex}", cloud_pending)).fetchone() == (
        "binding_required",
    )
    assert conn.execute(
        "SELECT outcome, attempts_remaining, employee_no FROM hr.line_web_pilot_match(%s, %s, %s)",
        (cloud_pending, national_id, BIRTH_DATE),
    ).fetchone() == ("birth_date_missing", 4, None)

    conn.execute("UPDATE hr.employee SET birth_date = %s WHERE employee_id = %s", (BIRTH_DATE, employee))
    assert conn.execute(
        "SELECT outcome FROM hr.line_web_pilot_match(%s, %s, %s)", (cloud_pending, national_id, BIRTH_DATE),
    ).fetchone() == ("matched",)


def test_leave_revoke_rebind_and_resignation(isolated_db):
    conn = isolated_db
    employee, number, national_id, _ = synthetic_employee(conn)
    admin, *_ = synthetic_employee(conn)
    provider = f"synthetic-{uuid4()}"
    pending, login, another_device, new_pending, new_login = (token_hash() for _ in range(5))
    conn.execute("UPDATE hr.employee SET employment_status = 'on_leave' WHERE employee_id = %s", (employee,))
    start(conn, provider, "old", pending)
    assert verify(conn, pending, national_id.lower())[0] == "matched"
    assert logged_in(conn, pending) is None
    assert confirm(conn, pending, login) == "authenticated"
    assert confirm(conn, pending, token_hash()) == "expired"
    assert start(conn, provider, "old", another_device)[0] == "authenticated"
    assert logged_in(conn, login) == logged_in(conn, another_device) == (employee, number)

    # A direct maintenance write; the administrator's revoke function is covered further down.
    conn.execute("""
        UPDATE hr.employee_line_binding SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s
        WHERE provider_id = %s AND line_user_id = 'old'
    """, (admin, provider))
    assert logged_in(conn, login) is None
    assert logged_in(conn, another_device) is None
    assert start(conn, provider, "old", token_hash())[0] == "binding_required"
    start(conn, provider, "new", new_pending)
    assert verify(conn, new_pending, national_id)[0] == "matched"
    assert confirm(conn, new_pending, new_login) == "authenticated"
    assert logged_in(conn, new_login) == (employee, number)
    assert logged_in(conn, login) is None
    assert conn.execute("""
        SELECT count(*), count(DISTINCT employee_id), count(revoked_at)
        FROM hr.employee_line_binding WHERE provider_id = %s
    """, (provider,)).fetchone() == (2, 1, 1)

    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (employee,))
    assert logged_in(conn, new_login) is None
    assert start(conn, provider, "new", token_hash())[0] == "ineligible"


def test_concurrent_failures_and_conflicting_employee_bindings(isolated_db):
    conn = isolated_db
    employee, _, national_id, department = synthetic_employee(conn)
    provider = f"synthetic-{uuid4()}"
    attempt_tokens = [token_hash() for _ in range(7)]
    for token in attempt_tokens:
        start(conn, provider, "shared-attempts", token)
    first, second, first_login, second_login = (token_hash() for _ in range(4))
    for subject, pending in (("one", first), ("two", second)):
        start(conn, provider, subject, pending)
        assert verify(conn, pending, national_id)[0] == "matched"
    # Independent PostgreSQL connections need to see the same synthetic fixtures.
    conn.commit()

    def concurrent(operation, inputs):
        barrier = Barrier(len(inputs), timeout=10)

        def run(args):
            with connection("test") as worker:
                worker.execute("SET LOCAL statement_timeout = '10s'")
                barrier.wait()
                return operation(worker, *args)

        with ThreadPoolExecutor(max_workers=len(inputs)) as pool:
            return list(pool.map(run, inputs))

    try:
        attempts = concurrent(verify, [(token, "synthetic-no-match") for token in attempt_tokens])
        assert sorted((status, remaining) for status, _, remaining in attempts) == (
            [("locked", 0)] * 3 + [("mismatch", remaining) for remaining in range(1, 5)]
        )
        assert conn.execute("""
            SELECT failure_count FROM hr.line_binding_window WHERE provider_id = %s AND line_user_id = 'shared-attempts'
        """, (provider,)).fetchone() == (5,)
        outcomes = concurrent(confirm, [(first, first_login), (second, second_login)])
        assert sorted(outcomes) == ["authenticated", "binding_conflict"]
        assert conn.execute("""
            SELECT count(*) FROM hr.employee_line_binding WHERE employee_id = %s AND revoked_at IS NULL
        """, (employee,)).fetchone() == (1,)
    finally:
        conn.rollback()
        with conn.transaction():
            conn.execute("""
                DELETE FROM hr.line_login_session
                WHERE pending_provider_id = %s OR binding_id IN (
                    SELECT binding_id FROM hr.employee_line_binding WHERE provider_id = %s
                )
            """, (provider, provider))
            conn.execute("DELETE FROM hr.line_binding_event WHERE provider_id = %s", (provider,))
            conn.execute("DELETE FROM hr.employee_line_binding WHERE provider_id = %s", (provider,))
            conn.execute("DELETE FROM hr.line_binding_window WHERE provider_id = %s", (provider,))
            conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = %s", (employee,))
            conn.execute("DELETE FROM hr.employee WHERE employee_id = %s", (employee,))
            conn.execute("DELETE FROM hr.department WHERE department_id = %s", (department,))


def test_one_active_employee_per_line_and_expired_login(isolated_db):
    conn = isolated_db
    first, _, first_national_id, _ = synthetic_employee(conn)
    second, second_number, second_national_id, _ = synthetic_employee(conn)
    provider, other_provider = (f"synthetic-{uuid4()}" for _ in range(2))
    pending, competing, first_login, second_login, other_pending = (token_hash() for _ in range(5))
    for token, national_id in ((pending, first_national_id), (competing, second_national_id)):
        assert start(conn, provider, "same-subject", token)[0] == "binding_required"
        assert verify(conn, token, national_id)[0] == "matched"
    assert confirm(conn, pending, first_login) == "authenticated"
    assert confirm(conn, competing, token_hash()) == "binding_conflict"
    assert start(conn, other_provider, "same-subject", other_pending)[0] == "binding_required"
    assert verify(conn, other_pending, second_national_id)[0] == "matched"
    assert confirm(conn, other_pending, second_login) == "authenticated"
    assert logged_in(conn, first_login)[0] == first
    assert logged_in(conn, second_login) == (second, second_number)
    conn.execute("""
        UPDATE hr.line_login_session
        SET created_at = now() - interval '5 hours', expires_at = now() - interval '1 hour'
        WHERE token_hash = %s
    """, (first_login,))
    assert logged_in(conn, first_login) is None
    assert logged_in(conn, second_login) == (second, second_number)


def test_binding_storage_and_functions_are_private(isolated_db):
    conn = isolated_db
    tables = ('employee_line_binding', 'line_binding_window', 'line_login_session')
    assert conn.execute("""
        SELECT count(*), bool_and(c.relrowsecurity AND pg_get_userbyid(c.relowner) = 'hr')
        FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'hr' AND c.relname = ANY(%s)
    """, (list(tables),)).fetchone() == (3, True)
    assert conn.execute("""
        SELECT bool_and(NOT has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
        FROM pg_roles AS r CROSS JOIN pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE r.rolname IN ('hr_collector', 'anon', 'authenticated', 'service_role')
          AND n.nspname = 'hr' AND c.relname = ANY(%s)
    """, (list(tables),)).fetchone() == (True,)
    assert conn.execute("""
        SELECT count(DISTINCT p.oid), bool_and(NOT p.prosecdef AND NOT has_function_privilege(r.rolname, p.oid, 'EXECUTE'))
        FROM pg_roles AS r CROSS JOIN pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE r.rolname IN ('hr_collector', 'anon', 'authenticated', 'service_role') AND n.nspname = 'hr'
          AND p.proname IN ('begin_line_login', 'verify_line_employee', 'confirm_line_binding', 'line_login_identity')
    """).fetchone() == (4, True)


def test_cloud_enrollment_uses_actual_employee_and_current_assignment(isolated_db):
    conn = isolated_db
    employee, employee_no, employee_document, unit = synthetic_employee(conn)
    manager, manager_no, manager_document, other_unit = synthetic_employee(conn)
    peer, *_ = synthetic_employee(conn)
    conn.execute("""
        INSERT INTO hr.department(department_id, name) OVERRIDING SYSTEM VALUE
        VALUES (1, 'Synthetic hospital') ON CONFLICT (department_id) DO NOTHING
    """)
    conn.execute("UPDATE hr.department SET parent_id = 1 WHERE department_id IN (%s, %s)", (unit, other_unit))
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id IN (%s, %s)", (unit, manager, peer))
    conn.execute(
        "INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, 'head')",
        (unit, manager),
    )

    def enroll(document, expected_no):
        pending, login = token_hash(), token_hash()
        subject = f"U{uuid4().hex}"
        assert conn.execute("SELECT outcome FROM hr.line_web_pilot_begin(%s, %s)", (subject, pending)).fetchone() == (
            "binding_required",
        )
        assert conn.execute("SELECT hr.line_web_pilot_confirm(%s, %s)", (pending, login)).fetchone() == (
            "match_required",
        )
        assert conn.execute(
            "SELECT outcome, employee_no FROM hr.line_web_pilot_match(%s, %s, %s)",
            (pending, document, BIRTH_DATE + timedelta(days=1)),
        ).fetchone() == ("mismatch", None)
        assert conn.execute(
            "SELECT outcome, employee_no FROM hr.line_web_pilot_match(%s, %s, %s)",
            (pending, document, BIRTH_DATE),
        ).fetchone() == ("matched", expected_no)
        return subject, pending, login

    subject, employee_pending, employee_login = enroll(employee_document, employee_no)
    _, manager_pending, manager_login = enroll(manager_document, manager_no)
    for pending, login in ((employee_pending, employee_login), (manager_pending, manager_login)):
        assert conn.execute("SELECT hr.line_web_pilot_confirm(%s, %s)", (pending, login)).fetchone() == (
            "authenticated",
        )
    _, duplicate_pending, duplicate_login = enroll(employee_document, employee_no)
    assert conn.execute("SELECT hr.line_web_pilot_confirm(%s, %s)", (duplicate_pending, duplicate_login)).fetchone() == (
        "binding_conflict",
    )
    assert conn.execute("SELECT outcome FROM hr.line_web_pilot_begin(%s, %s)", (subject, token_hash())).fetchone() == (
        "authenticated",
    )

    def scope(login, requested_unit=None):
        return conn.execute("SELECT * FROM hr.roster_web_pilot_workspace(%s, %s)", (login, requested_unit)).fetchone()

    assert conn.execute("SELECT hr.line_web_pilot_staff_role(%s)", (employee_login,)).fetchone() == ("employee",)
    assert conn.execute("SELECT hr.line_web_pilot_staff_role(%s)", (manager_login,)).fetchone() == ("department",)
    assert [person["employeeId"] for person in scope(employee_login)[3]] == [employee]
    assert {person["employeeId"] for person in scope(manager_login)[3]} == {employee, manager, peer}
    assert scope(manager_login, other_unit)[2:] == (None, [])
    conn.execute("UPDATE hr.department_manager SET end_date = CURRENT_DATE - 1 WHERE employee_id = %s", (manager,))
    assert conn.execute("SELECT hr.line_web_pilot_staff_role(%s)", (manager_login,)).fetchone() == ("employee",)
    assert [person["employeeId"] for person in scope(manager_login)[3]] == [manager]

    conn.execute(
        "UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s",
        (employee,),
    )
    assert conn.execute("SELECT * FROM hr.line_web_pilot_identity(%s)", (employee_login,)).fetchone() is None
    assert scope(employee_login) is None
    assert conn.execute("SELECT outcome FROM hr.line_web_pilot_begin(%s, %s)", (subject, token_hash())).fetchone() == (
        "ineligible",
    )
    conn.execute("SELECT hr.line_web_pilot_end(%s)", (manager_login,))
    assert scope(manager_login) is None


def test_cloud_line_functions_reject_sessions_from_other_providers(isolated_db):
    conn = isolated_db
    _, _, document, _ = synthetic_employee(conn)
    pending, login = token_hash(), token_hash()
    start(conn, f"synthetic-{uuid4()}", "line", pending)
    assert conn.execute("SELECT outcome FROM hr.line_web_pilot_match(%s, %s, %s)", (pending, document, BIRTH_DATE)).fetchone() == (
        "expired",
    )
    assert verify(conn, pending, document)[0] == "matched"
    assert conn.execute("SELECT hr.line_web_pilot_confirm(%s, %s)", (pending, login)).fetchone() == (None,)
    assert confirm(conn, pending, login) == "authenticated"
    assert conn.execute("SELECT * FROM hr.line_web_pilot_identity(%s)", (login,)).fetchone() is None
    conn.execute("SELECT hr.line_web_pilot_end(%s)", (login,))
    assert logged_in(conn, login) is not None


ADMIN_FUNCTIONS = ("admin_line_bindings", "admin_line_binding_events", "admin_line_binding_revoke")


def admin_login(conn):
    admin, number, *_ = synthetic_employee(conn)
    conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (admin,))
    return admin, number, sign_in(conn, admin)


def sign_in(conn, employee):
    binding = conn.execute("""
        INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id)
        VALUES (%s, 'line-admin-fixture', %s) RETURNING binding_id
    """, (employee, f"U{uuid4().hex}")).fetchone()[0]
    login = token_hash()
    conn.execute("""
        INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id)
        VALUES (%s, clock_timestamp() - interval '5 minutes', clock_timestamp() + interval '20 minutes', %s)
    """, (login, binding))
    return login


def bind(conn, provider, subject, national_id):
    pending, login = token_hash(), token_hash()
    assert start(conn, provider, subject, pending)[0] == "binding_required"
    assert verify(conn, pending, national_id)[0] == "matched"
    assert confirm(conn, pending, login) == "authenticated"
    return login


def overview(conn, login):
    return conn.execute("SELECT hr.admin_line_bindings(%s)", (login,)).fetchone()[0]


def revoke(conn, login, **request):
    return conn.execute("SELECT hr.admin_line_binding_revoke(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def events(conn, login, **request):
    return conn.execute("SELECT hr.admin_line_binding_events(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def listed(result, employee):
    return next((person for person in result["employees"] if person["employeeId"] == employee), None)


def test_admin_revokes_binding_ends_sign_ins_and_allows_rebinding(isolated_db):
    conn = isolated_db
    employee, number, national_id, _ = synthetic_employee(conn)
    admin, admin_number, admin_login_hash = admin_login(conn)
    provider = f"synthetic-{uuid4()}"
    login = bind(conn, provider, "old111", national_id)
    other_device = token_hash()
    assert start(conn, provider, "old111", other_device)[0] == "authenticated"

    assert overview(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert overview(conn, login)["status"] == 403
    assert revoke(conn, login, bindingId=str(uuid4()), reason="other")["status"] == 403
    assert events(conn, login)["status"] == 403

    state = overview(conn, admin_login_hash)
    assert state["viewerId"] == admin
    person = listed(state, employee)
    binding = person["binding"]
    assert (person["employeeNo"], person["employment"], person["hasNationalId"], person["hasBirthDate"]) == (
        number, "active", True, True,
    )
    assert binding["lineTail"] == "old111"
    assert set(person) == {"employeeId", "employeeNo", "name", "unit", "employment", "hasNationalId", "hasBirthDate", "binding"}

    target = binding["id"]
    assert revoke(conn, admin_login_hash, bindingId=target)["field"] == "reason"
    assert revoke(conn, admin_login_hash, bindingId=target, reason="lost")["field"] == "reason"
    assert revoke(conn, admin_login_hash, bindingId=target, reason="other", note="字" * 201)["field"] == "note"
    assert revoke(conn, admin_login_hash, bindingId="not-a-binding", reason="other")["status"] == 422
    assert revoke(conn, admin_login_hash, bindingId=str(uuid4()), reason="other")["status"] == 404
    own = listed(state, admin)["binding"]["id"]
    assert revoke(conn, admin_login_hash, bindingId=own, reason="other")["status"] == 422
    assert logged_in(conn, admin_login_hash) == (admin, admin_number)
    assert logged_in(conn, login) == (employee, number)

    result = revoke(conn, admin_login_hash, bindingId=target.upper(), reason="device_change", note="  換新手機  ")
    assert listed(result, employee)["binding"] is None
    assert logged_in(conn, login) is None and logged_in(conn, other_device) is None
    assert conn.execute("SELECT count(*) FROM hr.line_login_session WHERE binding_id = %s", (target,)).fetchone() == (0,)
    assert conn.execute("""
        SELECT revoked_by_employee_id, revoke_reason, revoke_note FROM hr.employee_line_binding WHERE binding_id = %s
    """, (target,)).fetchone() == (admin, "device_change", "換新手機")
    assert revoke(conn, admin_login_hash, bindingId=target, reason="other")["status"] == 409

    new_login = bind(conn, provider, "new222", national_id)
    assert logged_in(conn, new_login) == (employee, number)
    history = events(conn, admin_login_hash, employeeId=employee)
    assert history["nextCursor"] is None
    assert [(item["type"], item["reason"], item["note"], item["lineTail"]) for item in history["events"]] == [
        ("bound", None, None, "new222"),
        ("revoked", "device_change", "換新手機", "old111"),
        ("bound", None, None, "old111"),
    ]
    revoked = history["events"][1]
    assert revoked["actor"] == {"id": admin, "employeeNo": admin_number, "name": "Synthetic LINE employee"}
    assert revoked["employee"]["employeeNo"] == number
    assert [item["type"] for item in events(conn, admin_login_hash, employeeId=employee, type="revoked")["events"]] == [
        "revoked",
    ]


def test_failed_matches_keep_reasons_but_never_entered_values(isolated_db):
    conn = isolated_db
    holder, _, holder_id, _ = synthetic_employee(conn)
    missing, _, missing_id, _ = synthetic_employee(conn)
    former, _, former_id, _ = synthetic_employee(conn)
    _, _, admin_login_hash = admin_login(conn)
    conn.execute("UPDATE hr.employee SET birth_date = NULL WHERE employee_id = %s", (missing,))
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s", (former,))
    provider = f"synthetic-{uuid4()}"
    pending = token_hash()
    start(conn, provider, "guessing", pending)

    assert verify(conn, pending, "synthetic-no-match")[0] == "mismatch"
    assert verify(conn, pending, holder_id.lower(), date(1990, 1, 3))[0] == "mismatch"
    assert verify(conn, pending, missing_id)[0] == "birth_date_missing"
    assert verify(conn, pending, former_id)[0] == "mismatch"
    assert verify(conn, pending, holder_id, None)[0] == "locked"
    assert verify(conn, pending, holder_id)[0] == "locked"
    assert verify(conn, token_hash(), holder_id)[0] == "expired"

    rows = conn.execute("""
        SELECT event_type, reason, employee_id, binding_id, actor_employee_id, note, line_user_id
        FROM hr.line_binding_event WHERE provider_id = %s ORDER BY event_id
    """, (provider,)).fetchall()
    assert rows == [
        ("match_failed", "unknown_id", None, None, None, None, "guessing"),
        ("match_failed", "birth_date_mismatch", holder, None, None, None, "guessing"),
        ("match_failed", "birth_date_missing", missing, None, None, None, "guessing"),
        ("match_failed", "ineligible", former, None, None, None, "guessing"),
        ("match_failed", "birth_date_mismatch", holder, None, None, None, "guessing"),
        ("locked", None, holder, None, None, None, "guessing"),
    ]
    assert {column for (column,) in conn.execute("""
        SELECT attname FROM pg_attribute WHERE attrelid = 'hr.line_binding_event'::regclass AND attnum > 0 AND NOT attisdropped
    """)} == {"event_id", "occurred_at", "event_type", "reason", "employee_id", "binding_id", "provider_id",
              "line_user_id", "actor_employee_id", "note"}
    entered = [holder_id, missing_id, former_id, BIRTH_DATE.isoformat(), "1990-01-03"]
    assert conn.execute("""
        SELECT count(*) FROM hr.line_binding_event AS e
        WHERE e.provider_id = %s AND EXISTS (SELECT 1 FROM unnest(%s::text[]) AS v WHERE to_jsonb(e)::text ILIKE '%%' || v || '%%')
    """, (provider, entered)).fetchone() == (0,)

    page = events(conn, admin_login_hash, employeeId=holder)
    assert [(item["type"], item["reason"]) for item in page["events"]] == [
        ("locked", None), ("match_failed", "birth_date_mismatch"), ("match_failed", "birth_date_mismatch"),
    ]
    assert [item["reason"] for item in events(conn, admin_login_hash, employeeId=missing, type="match_failed")["events"]] == [
        "birth_date_missing",
    ]


def test_event_pages_follow_time_and_reject_unknown_filters(isolated_db):
    conn = isolated_db
    employee, *_ = synthetic_employee(conn)
    _, _, admin_login_hash = admin_login(conn)
    conn.execute("""
        INSERT INTO hr.line_binding_event(occurred_at, event_type, reason, employee_id, provider_id, line_user_id)
        SELECT clock_timestamp() - make_interval(mins => n), 'match_failed', 'birth_date_mismatch', %s, 'synthetic-page', 'page'
        FROM generate_series(1, 51) AS n
    """, (employee,))
    first = events(conn, admin_login_hash, employeeId=employee)
    assert len(first["events"]) == 50 and first["nextCursor"] == first["events"][-1]["id"]
    times = [item["occurredAt"] for item in first["events"]]
    assert times == sorted(times, reverse=True)
    second = events(conn, admin_login_hash, employeeId=employee, before=first["nextCursor"])
    assert len(second["events"]) == 1 and second["nextCursor"] is None
    assert second["events"][0]["occurredAt"] < times[-1]
    assert events(conn, admin_login_hash, employeeId=employee, type="bound") == {"events": [], "nextCursor": None}
    for request in ({"type": "deleted"}, {"type": 1}, {"employeeId": "1"}, {"before": 1.5}, {"before": -1}):
        assert events(conn, admin_login_hash, **request)["status"] == 422
    assert conn.execute("SELECT hr.admin_line_binding_events(%s, '[]')", (admin_login_hash,)).fetchone()[0]["status"] == 422


def test_existing_binding_history_and_event_shape(isolated_db):
    conn = isolated_db
    employee, *_ = synthetic_employee(conn)
    admin, *_ = synthetic_employee(conn)
    binding = conn.execute("""
        INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id, bound_at, revoked_at, revoked_by_employee_id)
        VALUES (%s, 'synthetic-history', %s, clock_timestamp() - interval '2 days', clock_timestamp() - interval '1 day', %s)
        RETURNING binding_id
    """, (employee, uuid4().hex, admin)).fetchone()[0]
    assert conn.execute("""
        SELECT event_type, reason, actor_employee_id FROM hr.line_binding_event WHERE binding_id = %s ORDER BY occurred_at
    """, (binding,)).fetchall() == [("bound", None, None), ("revoked", None, admin)]
    with pytest.raises(CheckViolation):
        with conn.transaction():
            conn.execute("UPDATE hr.employee_line_binding SET revoke_note = '' WHERE binding_id = %s", (binding,))
    with pytest.raises(CheckViolation):
        with conn.transaction():
            conn.execute("""
                INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id, revoke_reason)
                VALUES (%s, 'synthetic-history', %s, 'other')
            """, (admin, uuid4().hex))
    with pytest.raises(CheckViolation):
        with conn.transaction():
            conn.execute("""
                INSERT INTO hr.line_binding_event(event_type, reason, employee_id, provider_id, line_user_id)
                VALUES ('match_failed', 'typo', %s, 'synthetic-history', 'x')
            """, (employee,))


def test_concurrent_revocations_end_with_one_change(isolated_db):
    conn = isolated_db
    employee, _, national_id, department = synthetic_employee(conn)
    first_admin, _, first_login = admin_login(conn)
    second_admin, _, second_login = admin_login(conn)
    provider = f"synthetic-{uuid4()}"
    bind(conn, provider, "shared", national_id)
    target = listed(overview(conn, first_login), employee)["binding"]["id"]
    fixtures = [employee, first_admin, second_admin]
    departments = [department] + [row[0] for row in conn.execute(
        "SELECT department_id FROM hr.employee WHERE employee_id = ANY(%s)", ([first_admin, second_admin],))]
    conn.commit()

    def run(login):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = worker.execute("SELECT hr.admin_line_binding_revoke(%s, %s)",
                                    (login, Jsonb({"bindingId": target, "reason": "wrong_person"}))).fetchone()[0]
            worker.commit()
            return result

    barrier = Barrier(2, timeout=10)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, [first_login, second_login]))
        assert sorted(result.get("status", 200) for result in results) == [200, 409]
        assert conn.execute("""
            SELECT count(*) FROM hr.line_binding_event WHERE binding_id = %s AND event_type = 'revoked'
        """, (target,)).fetchone() == (1,)
    finally:
        conn.rollback()
        with conn.transaction():
            conn.execute("""
                DELETE FROM hr.line_login_session WHERE pending_provider_id = %s OR binding_id IN (
                    SELECT binding_id FROM hr.employee_line_binding WHERE employee_id = ANY(%s))
            """, (provider, fixtures))
            conn.execute("""
                DELETE FROM hr.line_binding_event
                WHERE provider_id = %s OR employee_id = ANY(%s) OR actor_employee_id = ANY(%s)
            """, (provider, fixtures, fixtures))
            conn.execute("DELETE FROM hr.employee_line_binding WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.line_binding_window WHERE provider_id = %s", (provider,))
            conn.execute("DELETE FROM hr.system_admin_grant WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.employee WHERE employee_id = ANY(%s)", (fixtures,))
            conn.execute("DELETE FROM hr.department WHERE department_id = ANY(%s)", (departments,))


def test_binding_admin_storage_and_functions_are_private(isolated_db):
    conn = isolated_db
    assert conn.execute("""
        SELECT c.relrowsecurity, pg_get_userbyid(c.relowner) FROM pg_class AS c WHERE c.oid = 'hr.line_binding_event'::regclass
    """).fetchone() == (True, "hr")
    assert conn.execute("""
        SELECT bool_and(NOT has_table_privilege(r.rolname, 'hr.line_binding_event', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_sequence_privilege(r.rolname, 'hr.line_binding_event_event_id_seq', 'USAGE,SELECT,UPDATE'))
        FROM pg_roles AS r
        WHERE r.rolname IN ('hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot', 'anon', 'authenticated', 'service_role')
    """).fetchone() in ((True,), (None,))
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname) FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname IN ('hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot',
            'anon', 'authenticated', 'service_role')
          AND p.proname IN ('line_binding_record_event', 'admin_line_binding_overview', 'admin_line_bindings',
            'admin_line_binding_events', 'admin_line_binding_revoke')
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    assert functions == [
        ("admin_line_binding_events", True, "hr", granted),
        ("admin_line_binding_overview", False, "hr", []),
        ("admin_line_binding_revoke", True, "hr", granted),
        ("admin_line_bindings", True, "hr", granted),
        ("line_binding_record_event", False, "hr", []),
    ]
