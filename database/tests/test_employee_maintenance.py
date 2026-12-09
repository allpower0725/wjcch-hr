"""Exercise the read-only employee maintenance functions with synthetic staff in wjcch_db_test."""

from datetime import date
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from uuid import uuid4

import pytest

ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


FEATURE = "employee_maintenance"
PICTURE = "https://profile.line-scdn.net/0hSyntheticMaintenance_Picture"
WEB_ROLES = ("hr_collector", "hr_line_web_test", "hr_line_web_tunnel", "hr_web_pilot", "anon", "authenticated",
             "service_role")
LIST_KEYS = {
    "employeeId", "employeeNo", "name", "unitId", "unit", "jobTitle", "jobDuty", "employmentType", "employment",
    "hireDate", "resignDate", "hasNationalId", "hasBirthDate", "avatarUrl",
}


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


def department(conn, parent, label="unit"):
    return conn.execute(
        "INSERT INTO hr.department(name, parent_id) VALUES (%s, %s) RETURNING department_id",
        (f"Synthetic {label} {uuid4().hex[:8]}", parent),
    ).fetchone()[0]


def employee(conn, unit, **fields):
    suffix = uuid4().hex[:8].upper()
    columns = {"employee_no": f"EM{suffix}", "name": f"Maintenance {suffix}", "department_id": unit, **fields}
    names = ", ".join(columns)
    marks = ", ".join(["%s"] * len(columns))
    return conn.execute(
        f"INSERT INTO hr.employee({names}) VALUES ({marks}) RETURNING employee_id", tuple(columns.values()),
    ).fetchone()[0]


def assign(conn, unit, person, role="head"):
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, %s)",
                 (unit, person, role))


def sign_in(conn, person, picture=None):
    binding = conn.execute("""
        INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id, picture_url, picture_checked_at)
        VALUES (%s, 'maintenance-fixture', %s, %s, CASE WHEN %s::text IS NOT NULL THEN clock_timestamp() END)
        RETURNING binding_id
    """, (person, f"U{uuid4().hex}", picture, picture)).fetchone()[0]
    login = token_hash()
    conn.execute("""
        INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id)
        VALUES (%s, clock_timestamp() - interval '5 minutes', clock_timestamp() + interval '20 minutes', %s)
    """, (login, binding))
    return login


def staff(conn):
    """A hospital, one first-level department and one unit below it, each with a manager, plus a plain employee."""
    hospital(conn)
    top = department(conn, 1, "department")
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


def make_admin(conn):
    person = employee(conn, department(conn, None, "admin"))
    conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (person,))
    return person


def listing(conn, login):
    return conn.execute("SELECT hr.employee_maintenance_list(%s)", (login,)).fetchone()[0]


def detail(conn, login, person):
    return conn.execute("SELECT hr.employee_maintenance_detail(%s, %s)", (login, person)).fetchone()[0]


def listed(result, person):
    return next((entry for entry in result["employees"] if entry["employeeId"] == person), None)


def test_access_follows_feature_access(isolated_db):
    conn = isolated_db
    people, _, _ = staff(conn)
    admin = make_admin(conn)
    logins = {role: sign_in(conn, person) for role, person in people.items()}
    logins["admin"] = sign_in(conn, admin)

    for role in ("executive", "department", "admin"):
        result = listing(conn, logins[role])
        assert "status" not in result, role
        assert result["viewerId"] == (admin if role == "admin" else people[role])
        assert detail(conn, logins[role], people["employee"])["employee"]["employeeId"] == people["employee"]
    for role in ("unit", "employee"):
        assert listing(conn, logins[role]) == {"status": 403, "error": "沒有使用「員工資料維護」的權限。"}
        assert detail(conn, logins[role], people["executive"]) == {"status": 403, "error": "沒有使用「員工資料維護」的權限。"}

    # An individual grant opens it and revoking the grant closes it again at once.
    grant = conn.execute("""
        INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
        VALUES (%s, %s, %s, 'synthetic grant') RETURNING grant_id
    """, (FEATURE, people["employee"], admin)).fetchone()[0]
    assert "status" not in listing(conn, logins["employee"])
    conn.execute("""
        UPDATE hr.access_feature_grant SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s,
          revoke_note = 'synthetic revoke' WHERE grant_id = %s
    """, (admin, grant))
    assert listing(conn, logins["employee"])["status"] == 403

    # Leave keeps the sign-in but not the feature; resignation ends the sign-in.
    conn.execute("UPDATE hr.employee SET employment_status = 'on_leave' WHERE employee_id = %s", (people["department"],))
    assert listing(conn, logins["department"])["status"] == 403
    conn.execute("""
        UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s
    """, (people["executive"],))
    assert listing(conn, logins["executive"]) == {"status": 401, "error": "請重新登入。"}
    assert listing(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert detail(conn, token_hash(), people["employee"]) == {"status": 401, "error": "請重新登入。"}


def test_list_omits_personal_values(isolated_db):
    conn = isolated_db
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    unit = department(conn, None)
    national_id = f"Z1{uuid4().int % 100_000_000:08d}"
    person = employee(conn, unit, national_id=national_id, birth_date=date(1987, 3, 4), mobile_phone="0911000999",
                      email=f"synthetic-{uuid4().hex[:8]}@example.test", address_city="合成市", address_district="合成區",
                      address_detail="合成路 99 號", note="合成備註", hire_date=date(2020, 5, 6))
    bare = employee(conn, unit)

    result = listing(conn, login)
    entry = listed(result, person)
    assert set(entry) == LIST_KEYS
    assert entry["hasNationalId"] is True and entry["hasBirthDate"] is True
    assert entry["hireDate"] == "2020-05-06" and entry["employment"] == "active" and entry["unitId"] == unit
    assert (listed(result, bare)["hasNationalId"], listed(result, bare)["hasBirthDate"]) == (False, False)
    text = json.dumps(result, ensure_ascii=False)
    for value in (national_id, "1987-03-04", "0911000999", "@example.test", "合成路", "合成備註"):
        assert value not in text


def test_units_form_a_tree(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    admin = make_admin(conn)
    empty = department(conn, top, "empty")
    resigned_unit = department(conn, top, "former")
    employee(conn, resigned_unit, employment_status="resigned", hire_date=date(2020, 1, 1), resign_date=date(2021, 1, 1))

    result = listing(conn, sign_in(conn, admin))
    units = {u["id"]: u for u in result["units"]}
    assert (units[1]["depth"], units[1]["parentId"]) == (0, None)
    assert (units[top]["depth"], units[top]["parentId"]) == (1, 1)
    assert (units[unit]["depth"], units[unit]["parentId"]) == (2, top)
    # Units are listed only when someone, current or former, belongs to them or below them.
    assert resigned_unit in units and empty not in units
    order = [u["id"] for u in result["units"]]
    assert order.index(1) < order.index(top) < order.index(unit)
    assert listed(result, people["unit"])["unit"] == units[unit]["name"]


def test_detail_returns_full_record(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    title = conn.execute("INSERT INTO hr.job_title(name) VALUES (%s) RETURNING job_title_id", (f"職稱{uuid4().hex[:6]}",)).fetchone()[0]
    duty = conn.execute("INSERT INTO hr.job_duty(name) VALUES (%s) RETURNING job_duty_id", (f"職務{uuid4().hex[:6]}",)).fetchone()[0]
    kind = conn.execute("INSERT INTO hr.employment_type(name) VALUES (%s) RETURNING employment_type_id",
                        (f"類別{uuid4().hex[:6]}",)).fetchone()[0]
    national_id = f"Z1{uuid4().int % 100_000_000:08d}"
    email = f"synthetic-{uuid4().hex[:8]}@example.test"
    person = employee(conn, unit, gender="F", national_id=national_id, birth_date=date(1987, 3, 4), job_title_id=title,
                      job_duty_id=duty, employment_type_id=kind, hire_date=date(2020, 5, 6), mobile_phone="0911000999",
                      phone_area="04", phone_number="23300000", phone_ext="123", email=email, address_city="合成市",
                      address_district="合成區", address_detail="合成路 99 號", attendance_required=False,
                      attendance_exception_reason="合成例外", note="合成備註")

    record = detail(conn, login, person)["employee"]
    names = dict(conn.execute("SELECT department_id, name FROM hr.department WHERE department_id IN (%s, %s)", (top, unit)).fetchall())
    expected = {
        "employeeId": person, "gender": "F", "nationalId": national_id, "birthDate": "1987-03-04", "unitId": unit,
        "unitPath": f"{names[top]}／{names[unit]}", "employment": "active", "hireDate": "2020-05-06", "resignDate": None,
        "mobilePhone": "0911000999", "phoneArea": "04", "phoneNumber": "23300000", "phoneExt": "123", "email": email,
        "addressCity": "合成市", "addressDistrict": "合成區", "addressDetail": "合成路 99 號",
        "attendanceRequired": False, "attendanceExceptionReason": "合成例外", "note": "合成備註",
        "avatarUrl": None, "lineBoundAt": None,
    }
    assert {key: record[key] for key in expected} == expected
    assert record["jobTitle"].startswith("職稱") and record["jobDuty"].startswith("職務")
    assert record["employmentType"].startswith("類別")
    assert record["createdAt"] and record["updatedAt"]
    # Someone placed directly at the hospital shows the hospital itself.
    root = conn.execute("SELECT name FROM hr.department WHERE department_id = 1").fetchone()[0]
    assert detail(conn, login, people["executive"])["employee"]["unitPath"] == root


def test_detail_rejects_unknown_employee(isolated_db):
    conn = isolated_db
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    missing = conn.execute("SELECT coalesce(max(employee_id), 0) + 1000 FROM hr.employee").fetchone()[0]
    assert detail(conn, login, missing) == {"status": 404, "error": "找不到這位員工，請重新載入。"}
    assert detail(conn, login, None) == {"status": 404, "error": "找不到這位員工，請重新載入。"}


def test_avatar_comes_from_active_binding(isolated_db):
    conn = isolated_db
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    person = employee(conn, department(conn, None))
    sign_in(conn, person, PICTURE)

    assert listed(listing(conn, login), person)["avatarUrl"] == PICTURE
    record = detail(conn, login, person)["employee"]
    assert record["avatarUrl"] == PICTURE and record["lineBoundAt"]

    conn.execute("""
        UPDATE hr.employee_line_binding SET revoked_at = clock_timestamp(), revoked_by_employee_id = %s
        WHERE employee_id = %s AND revoked_at IS NULL
    """, (admin, person))
    assert listed(listing(conn, login), person)["avatarUrl"] is None
    record = detail(conn, login, person)["employee"]
    assert (record["avatarUrl"], record["lineBoundAt"]) == (None, None)


def test_detail_lists_education_licenses_roles_and_punch_accounts(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    zk = conn.execute("SELECT coalesce(max(zk_user_id), 0) + 1 FROM hr.employee").fetchone()[0]
    person = employee(conn, unit, zk_user_id=zk)
    led = department(conn, top, "led")
    other = department(conn, top, "other")
    ended = department(conn, top, "ended")
    names = dict(conn.execute("SELECT department_id, name FROM hr.department WHERE department_id IN (%s, %s, %s, %s)",
                              (top, unit, led, other)).fetchall())

    conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
        VALUES (%s, '合成高中', NULL, false), (%s, '合成大學', '合成學系', true)
    """, (person, person))
    kind = f"合成證照{uuid4().hex[:6]}"
    license_type = conn.execute("INSERT INTO hr.license_type(name) VALUES (%s) RETURNING license_type_id",
                                (kind,)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to, has_no_expiry)
        VALUES (%s, %s, NULL, NULL, NULL, false),
               (%s, %s, 'C-001', DATE '2020-01-01', DATE '2021-12-31', false),
               (%s, %s, 'C-002', DATE '2022-01-01', NULL, true)
    """, (person, license_type) * 3)

    assign(conn, led, person)
    assign(conn, other, person, "acting")
    conn.execute("""
        INSERT INTO hr.department_manager(department_id, employee_id, role, start_date, end_date)
        VALUES (%s, %s, 'deputy', DATE '2020-01-01', DATE '2021-01-01')
    """, (ended, person))

    devices = [conn.execute("""
        INSERT INTO hr.punch_device(serial_no, name, is_active) VALUES (%s, %s, %s) RETURNING punch_device_id
    """, (f"SYN{uuid4().hex[:10]}", f"合成卡機{label}", active)).fetchone()[0] for label, active in (("甲", True), ("乙", False))]
    account = f"9{uuid4().int % 10_000_000:07d}"
    for device in devices:
        conn.execute("INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no) VALUES (%s, %s, %s)",
                     (person, device, account))

    record = detail(conn, login, person)["employee"]
    # The old ZKTime number stays in hr.employee but is not part of the detail.
    assert "zkUserId" not in record
    schools = dict(conn.execute("SELECT school_name, employee_education_id FROM hr.employee_education WHERE employee_id = %s",
                                (person,)).fetchall())
    assert record["education"] == [
        {"id": schools["合成大學"], "school": "合成大學", "major": "合成學系", "highest": True},
        {"id": schools["合成高中"], "school": "合成高中", "major": None, "highest": False},
    ]
    held = [row[0] for row in conn.execute("""
        SELECT employee_license_id FROM hr.employee_license WHERE employee_id = %s ORDER BY valid_from NULLS FIRST
    """, (person,)).fetchall()]
    assert record["licenses"] == [
        {"id": held[0], "licenseTypeId": license_type, "name": kind, "certificateNo": None, "validFrom": None,
         "validTo": None, "noExpiry": False, "status": "validity_unknown"},
        {"id": held[1], "licenseTypeId": license_type, "name": kind, "certificateNo": "C-001", "validFrom": "2020-01-01",
         "validTo": "2021-12-31", "noExpiry": False, "status": "expired"},
        {"id": held[2], "licenseTypeId": license_type, "name": kind, "certificateNo": "C-002", "validFrom": "2022-01-01",
         "validTo": None, "noExpiry": True, "status": "valid"},
    ]
    # Current assignments and those still to come, not ended ones, each with the unit's path like the employee's own unit.
    def shown(roles):
        return sorted(({key: role[key] for key in ("unitId", "unitPath", "role", "start", "end")} for role in roles),
                      key=lambda role: role["unitId"])
    assert shown(record["managerRoles"]) == shown([
        {"unitId": led, "unitPath": f"{names[top]}／{names[led]}", "role": "head", "start": None, "end": None},
        {"unitId": other, "unitPath": f"{names[top]}／{names[other]}", "role": "acting", "start": None, "end": None},
    ])
    assert record["unitPath"] == f"{names[top]}／{names[unit]}"
    assert record["punchAccounts"] == [
        {"device": "合成卡機甲", "deviceUserNo": account, "active": True},
        {"device": "合成卡機乙", "deviceUserNo": account, "active": False},
    ]

    # Someone with none of these gets empty lists, and the hospital deputy keeps the hospital as the path.
    bare = detail(conn, login, people["employee"])["employee"]
    assert (bare["education"], bare["licenses"], bare["managerRoles"], bare["punchAccounts"]) == ([], [], [], [])
    root = conn.execute("SELECT name FROM hr.department WHERE department_id = 1").fetchone()[0]
    assert shown(detail(conn, login, people["executive"])["employee"]["managerRoles"]) == [
        {"unitId": 1, "unitPath": root, "role": "deputy", "start": None, "end": None}]


def test_read_functions_are_private(isolated_db):
    conn = isolated_db
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname) FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s) AND p.proname LIKE 'employee\\_maintenance\\_%%'
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    assert functions == [
        ("employee_maintenance_detail", True, "hr", granted),
        ("employee_maintenance_list", True, "hr", granted),
        ("employee_maintenance_overview", False, "hr", []),
        ("employee_maintenance_reachable", False, "hr", []),
        ("employee_maintenance_record", False, "hr", []),
        ("employee_maintenance_save", True, "hr", granted),
        ("employee_maintenance_scope", False, "hr", []),
        ("employee_maintenance_units", False, "hr", []),
    ]
