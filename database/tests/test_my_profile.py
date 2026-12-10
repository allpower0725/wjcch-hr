"""Exercise 我的資料: a signed-in employee reads their own record, masked and trimmed, with synthetic staff."""

from datetime import datetime
from uuid import uuid4
from zoneinfo import ZoneInfo

from test_employee_maintenance import PICTURE, WEB_ROLES, department, employee, isolated_db, sign_in, staff, token_hash

TAIPEI = ZoneInfo("Asia/Taipei")
PROFILE_KEYS = {
    "employeeNo", "name", "gender", "birthDate", "nationalId", "unitPath", "jobTitle", "jobDuty", "employmentType",
    "employment", "hireDate", "mobilePhone", "phoneArea", "phoneNumber", "phoneExt", "email", "addressCity",
    "addressDistrict", "addressDetail", "avatarUrl", "managerRoles", "education", "licenses",
}


def my_profile(conn, login):
    return conn.execute("SELECT hr.my_profile(%s)", (login,)).fetchone()[0]


def national_id(conn):
    """A free, well-formed ID; the check digit is not validated by the table."""
    while True:
        value = f"Z{uuid4().int % 10**9:09d}"
        if not conn.execute("SELECT 1 FROM hr.employee WHERE national_id = %s", (value,)).fetchone():
            return value


def test_profile_requires_sign_in(isolated_db):
    assert my_profile(isolated_db, token_hash()) == {"status": 401, "error": "請重新登入。"}


def test_profile_returns_own_record_trimmed_and_masked(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    names = dict(conn.execute("SELECT department_id, name FROM hr.department WHERE department_id IN (%s, %s)",
                              (top, unit)).fetchall())
    title = conn.execute("INSERT INTO hr.job_title(name) VALUES (%s) RETURNING job_title_id",
                         (f"合成職稱{uuid4().hex[:6]}",)).fetchone()[0]
    identity = national_id(conn)
    person = employee(conn, unit, gender="F", birth_date="1990-05-06", national_id=identity, job_title_id=title,
                      hire_date="2018-03-01", mobile_phone="0912345678", phone_area="02", phone_number="23456789",
                      phone_ext="1234", email=f"syn{uuid4().hex[:8]}@example.test", address_city="臺北市",
                      address_district="中正區", address_detail="合成路 1 號", note="人事備註")
    conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
        VALUES (%s, '合成高中', NULL, false), (%s, '合成大學', '合成學系', true)
    """, (person, person))
    kind = f"合成證照{uuid4().hex[:6]}"
    license_type = conn.execute("INSERT INTO hr.license_type(name) VALUES (%s) RETURNING license_type_id",
                                (kind,)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to, has_no_expiry)
        VALUES (%s, %s, 'C-001', DATE '2020-01-01', DATE '2021-12-31', false)
    """, (person, license_type))
    led = department(conn, top, "led")
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, 'acting')",
                 (led, person))
    login = sign_in(conn, person, PICTURE)

    result = my_profile(conn, login)
    assert result["today"] == datetime.now(TAIPEI).date().isoformat()
    profile = result["profile"]
    # Only what the person may see of themselves: no internal ids, note, history or punch accounts.
    assert set(profile) == PROFILE_KEYS
    assert profile["nationalId"] == identity[:3] + "*****" + identity[-2:]
    expected = {
        "name": conn.execute("SELECT name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0],
        "gender": "F", "birthDate": "1990-05-06", "unitPath": f"{names[top]}／{names[unit]}",
        "employment": "active", "hireDate": "2018-03-01", "mobilePhone": "0912345678", "phoneArea": "02",
        "phoneNumber": "23456789", "phoneExt": "1234", "addressCity": "臺北市", "addressDistrict": "中正區",
        "addressDetail": "合成路 1 號", "avatarUrl": PICTURE, "jobDuty": None, "employmentType": None,
    }
    assert {key: profile[key] for key in expected} == expected
    assert profile["jobTitle"].startswith("合成職稱")
    assert [(item["school"], item["major"], item["highest"]) for item in profile["education"]] == [
        ("合成大學", "合成學系", True), ("合成高中", None, False)]
    assert [(item["name"], item["certificateNo"], item["validTo"], item["status"]) for item in profile["licenses"]] == [
        (kind, "C-001", "2021-12-31", "expired")]
    led_name = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (led,)).fetchone()[0]
    assert profile["managerRoles"] == [
        {"unitPath": f"{names[top]}／{led_name}", "role": "acting", "start": None, "end": None}]

    # Someone else's sign-in sees their own record, never this one.
    other = my_profile(conn, sign_in(conn, people["employee"]))["profile"]
    assert other["employeeNo"] != profile["employeeNo"]
    assert (other["nationalId"], other["avatarUrl"], other["education"], other["licenses"], other["managerRoles"]) == (
        None, None, [], [], [])


def test_profile_open_while_on_leave_but_not_after_resigning(isolated_db):
    conn = isolated_db
    people, _top, _unit = staff(conn)
    person = people["employee"]
    login = sign_in(conn, person)

    conn.execute("UPDATE hr.employee SET employment_status = 'on_leave' WHERE employee_id = %s", (person,))
    assert my_profile(conn, login)["profile"]["employment"] == "on_leave"

    conn.execute("""
        UPDATE hr.employee SET employment_status = 'resigned', resign_date = DATE '2026-01-31' WHERE employee_id = %s
    """, (person,))
    assert my_profile(conn, login) == {"status": 401, "error": "請重新登入。"}


def test_profile_function_is_private(isolated_db):
    conn = isolated_db
    row = conn.execute("""
        SELECT p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND p.proname = 'my_profile' AND r.rolname = ANY(%s)
        GROUP BY p.prosecdef, p.provolatile, p.proowner
    """, (list(WEB_ROLES),)).fetchone()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert row == (True, "s", "hr", ["hr_web_pilot"] if pilot else [])
    # PUBLIC never gets it back through a default grant.
    assert not conn.execute("""
        SELECT has_function_privilege('public', 'hr.my_profile(bytea)', 'EXECUTE')
    """).fetchone()[0]
