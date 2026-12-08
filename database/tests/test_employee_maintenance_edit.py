"""Exercise employee creation, editing and the change history with synthetic staff in wjcch_db_test."""

from datetime import date
import json
from uuid import uuid4

import pytest

from test_employee_maintenance import (WEB_ROLES, department, employee, isolated_db, listing, make_admin, sign_in,
                                       staff, token_hash)

FIELDS = (
    "employeeNo", "name", "gender", "birthDate", "nationalId", "unitId", "jobTitleId", "jobDutyId", "employmentTypeId",
    "employment", "hireDate", "resignDate", "mobilePhone", "phoneArea", "phoneNumber", "phoneExt", "email",
    "addressCity", "addressDistrict", "addressDetail", "attendanceRequired", "attendanceExceptionReason", "note",
)
SHAPE = {"status": 400, "error": "員工資料的格式有誤，請重新載入後再試。"}
STALE = {"status": 409, "error": "這位員工的資料已被其他人更新，請重新開啟後再修改。"}
LETTERS = "ABCDEFGHJKLMNPQRSTUVXYWZIO"


def national_id(first="Z", second="1"):
    """A synthetic ID number with a valid check digit."""
    body = f"{second}{uuid4().int % 10**7:07d}"
    code = LETTERS.index(first) + 10
    lead = int(body[0]) if body[0].isdigit() else (LETTERS.index(body[0]) + 10) % 10
    total = code // 10 + code % 10 * 9 + lead * 8 + sum(int(d) * w for d, w in zip(body[1:], range(7, 0, -1)))
    return f"{first}{body}{(10 - total % 10) % 10}"


def number():
    return f"T{uuid4().int % 10**6:06d}"


def lookups(conn):
    tag = uuid4().hex[:6]
    return {
        "title": conn.execute("INSERT INTO hr.job_title(name) VALUES (%s) RETURNING job_title_id", (f"職稱{tag}",)).fetchone()[0],
        "duty": conn.execute("INSERT INTO hr.job_duty(name) VALUES (%s) RETURNING job_duty_id", (f"職務{tag}",)).fetchone()[0],
        "kind": conn.execute("INSERT INTO hr.employment_type(name) VALUES (%s) RETURNING employment_type_id",
                             (f"類別{tag}",)).fetchone()[0],
    }


def new_person(unit, options, **changes):
    return {
        "employeeNo": number(), "name": "合成員工", "gender": "F", "birthDate": "1990-01-02", "nationalId": national_id(),
        "unitId": unit, "jobTitleId": options["title"], "jobDutyId": options["duty"],
        "employmentTypeId": options["kind"], "employment": "active", "hireDate": "2020-05-06", "resignDate": None,
        "mobilePhone": None, "phoneArea": None, "phoneNumber": None, "phoneExt": None, "email": None,
        "addressCity": None, "addressDistrict": None, "addressDetail": None, "attendanceRequired": True,
        "attendanceExceptionReason": None, "note": None, "education": [], "licenses": [], **changes,
    }


def record(conn, person):
    return conn.execute("SELECT hr.employee_maintenance_record(%s)", (person,)).fetchone()[0]


def qualifications(current):
    """The education and licenses of a record as the form sends them back."""
    return {
        "education": [{key: item[key] for key in ("id", "school", "major", "highest")} for item in current["education"]],
        "licenses": [{key: item[key] for key in ("id", "licenseTypeId", "certificateNo", "validFrom", "validTo", "noExpiry")}
                     for item in current["licenses"]],
    }


def edit(conn, person, **changes):
    current = record(conn, person)
    return {"employeeId": person, "updatedAt": current["updatedAt"],
            "employee": {**{key: current[key] for key in FIELDS}, **qualifications(current), **changes}}


def create(employee_input):
    return {"employeeId": None, "updatedAt": None, "employee": employee_input}


def save(conn, login, request):
    return conn.execute("SELECT hr.employee_maintenance_save(%s, %s::jsonb)", (login, json.dumps(request))).fetchone()[0]


def settle(conn):
    """Close this transaction's history entries as a commit would, so later changes start new ones."""
    conn.execute("UPDATE hr.employee_change_event SET transaction_id = NULL WHERE transaction_id = pg_current_xact_id()")


def events(conn, person):
    return conn.execute("""
        SELECT action, actor_employee_id, changes FROM hr.employee_change_event
        WHERE employee_id = %s ORDER BY occurred_at, event_id
    """, (person,)).fetchall()


def editor(conn):
    """A department head, who may use employee maintenance but is not a system administrator."""
    people, top, unit = staff(conn)
    return people, top, unit, sign_in(conn, people["department"])


def placed(conn, unit, options, **fields):
    """An existing employee with complete required fields, last updated an hour ago."""
    return employee(conn, unit, job_title_id=options["title"], job_duty_id=options["duty"],
                    employment_type_id=options["kind"], updated_at=conn.execute(
                        "SELECT now() - interval '1 hour'").fetchone()[0], **{"gender": "F", **fields})


def test_save_requires_sign_in_and_access(isolated_db):
    conn = isolated_db
    people, _, unit = staff(conn)
    options = lookups(conn)
    request = create(new_person(unit, options))
    before = conn.execute("SELECT count(*) FROM hr.employee").fetchone()[0]

    assert save(conn, token_hash(), request) == {"status": 401, "error": "請重新登入。"}
    assert save(conn, sign_in(conn, people["employee"]), request) == {
        "status": 403, "error": "沒有使用「員工資料維護」的權限。"}
    assert conn.execute("SELECT count(*) FROM hr.employee").fetchone()[0] == before


def test_create_with_identity_by_any_editor(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    options = lookups(conn)
    code, identity = number(), national_id()

    result = save(conn, login, create(new_person(unit, options, employeeNo=f" {code.lower()} ",
                                                 nationalId=f"{identity[:5].lower()} {identity[5:]}")))
    created = result["employee"]
    assert (created["employeeNo"], created["nationalId"], created["unitId"]) == (code, identity, unit)
    assert (created["jobTitleId"], created["jobDutyId"], created["employmentTypeId"]) == (
        options["title"], options["duty"], options["kind"])
    actor = conn.execute("SELECT employee_no, name FROM hr.employee WHERE employee_id = %s", (people["department"],)).fetchone()
    assert created["historyTotal"] == 1
    assert created["history"][0]["action"] == "created" and created["history"][0]["changes"] == []
    assert created["history"][0]["actor"] == {"employeeId": people["department"], "employeeNo": actor[0], "name": actor[1]}

    assert save(conn, login, create(new_person(unit, options, nationalId=None))) == {
        "status": 400, "error": "請輸入身分證號。", "field": "nationalId"}
    assert save(conn, login, create(new_person(unit, options, employeeNo="  "))) == {
        "status": 400, "error": "請輸入員工編號。", "field": "employeeNo"}


def test_identity_fields_need_system_admin(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    admin_login = sign_in(conn, make_admin(conn))
    identity = national_id()
    person = placed(conn, unit, options, national_id=identity)
    missing = placed(conn, unit, options)

    assert save(conn, login, edit(conn, person, employeeNo=number())) == {
        "status": 403, "error": "只有系統管理者可以修改員工編號。", "field": "employeeNo"}
    assert save(conn, login, edit(conn, person, nationalId=national_id())) == {
        "status": 403, "error": "只有系統管理者可以修改身分證號。", "field": "nationalId"}
    assert save(conn, login, edit(conn, missing, nationalId=national_id()))["status"] == 403
    # The stored employee number need not match today's format to keep it.
    assert save(conn, login, edit(conn, person, note="合成"))["employee"]["note"] == "合成"

    code, replacement = number(), national_id()
    saved = save(conn, admin_login, edit(conn, person, employeeNo=code, nationalId=replacement))["employee"]
    assert (saved["employeeNo"], saved["nationalId"]) == (code, replacement)
    changes = saved["history"][0]["changes"]
    assert changes[0]["field"] == "employeeNo" and changes[0]["after"] == code
    assert changes[1] == {"field": "nationalId"}
    assert identity not in json.dumps(saved["history"]) and replacement not in json.dumps(saved["history"])
    assert save(conn, admin_login, edit(conn, person, nationalId=None)) == {
        "status": 400, "error": "請輸入身分證號。", "field": "nationalId"}
    assert save(conn, admin_login, edit(conn, person, employeeNo="T12")) == {
        "status": 400, "error": "員工編號須為 1 個英文大寫字母加 3–9 位數字。", "field": "employeeNo"}


def test_cannot_change_own_status(isolated_db):
    conn = isolated_db
    people, _, _, login = editor(conn)
    admin = make_admin(conn)
    refused = {"status": 403, "error": "不能變更自己的人事狀態。", "field": "employment"}
    for person, sign in ((people["department"], login), (admin, sign_in(conn, admin))):
        options = lookups(conn)
        complete = {"jobTitleId": options["title"], "jobDutyId": options["duty"], "employmentTypeId": options["kind"],
                    "gender": "M"}
        assert save(conn, sign, edit(conn, person, employment="on_leave", **complete)) == refused
        assert save(conn, sign, edit(conn, person, note="自己的備註", **complete))["employee"]["note"] == "自己的備註"


def test_fields_are_normalized(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    address = f"Someone.{uuid4().hex[:6]}@Example.TEST"

    saved = save(conn, login, create(new_person(
        unit, options, name="  王小明  ", gender=" M ", email=f" {address} ", mobilePhone="0912-345 678", phoneArea=" 04 ",
        phoneNumber="2330 0000", phoneExt=" 123 ", addressCity=" 臺中市 ", note="   ", employment="active",
        resignDate="2024-01-01", attendanceRequired=True, attendanceExceptionReason="不需要",
        birthDate="1990-01-02")))["employee"]
    assert (saved["name"], saved["gender"], saved["email"]) == ("王小明", "M", address.lower())
    assert (saved["mobilePhone"], saved["phoneArea"], saved["phoneNumber"], saved["phoneExt"]) == (
        "0912345678", "04", "23300000", "123")
    assert (saved["addressCity"], saved["note"], saved["resignDate"], saved["attendanceExceptionReason"]) == (
        "臺中市", None, None, None)

    # Full-width letters and digits from a Chinese keyboard count as the plain ones.
    code = number()
    wide = "".join(chr(ord(c) + 0xFEE0) for c in code)
    assert save(conn, login, create(new_person(unit, options, employeeNo=wide)))["employee"]["employeeNo"] == code


FIELD_RULES = [
    ({"name": " "}, "name", "請輸入姓名。"),
    ({"name": "名" * 51}, "name", "姓名最多 50 字。"),
    ({"gender": None}, "gender", "請選擇性別。"),
    ({"gender": " "}, "gender", "請選擇性別。"),
    ({"employeeNo": "AB123"}, "employeeNo", "員工編號須為 1 個英文大寫字母加 3–9 位數字。"),
    ({"birthDate": "2099-01-01"}, "birthDate", "請輸入 1900 年以後、不晚於今天的出生日期。"),
    ({"birthDate": "1899-12-31"}, "birthDate", "請輸入 1900 年以後、不晚於今天的出生日期。"),
    ({"nationalId": "A123456788"}, "nationalId", "身分證號格式或檢查碼不正確，請核對證件。"),
    ({"nationalId": "1234567890"}, "nationalId", "身分證號格式或檢查碼不正確，請核對證件。"),
    ({"unitId": None}, "unitId", "請選擇單位。"),
    ({"jobDutyId": None}, "jobDutyId", "請選擇職務。"),
    ({"jobTitleId": None}, "jobTitleId", "請選擇職稱。"),
    ({"employmentTypeId": None}, "employmentTypeId", "請選擇聘用類別。"),
    ({"employment": None}, "employment", "請選擇人事狀態。"),
    ({"hireDate": "1899-01-01"}, "hireDate", "請輸入 1900 年以後的到職日。"),
    ({"employment": "resigned", "resignDate": None}, "resignDate", "離職時請填寫離職日。"),
    ({"employment": "resigned", "resignDate": "2020-05-05"}, "resignDate", "離職日不能早於到職日。"),
    ({"mobilePhone": "0812345678"}, "mobilePhone", "手機須為 09 開頭的 10 位數字。"),
    ({"phoneArea": "4", "phoneNumber": "23300000"}, "phoneArea", "區碼須為 0 開頭的 2–4 位數字。"),
    ({"phoneNumber": "1234"}, "phoneNumber", "電話須為 5–8 位數字。"),
    ({"phoneArea": "04"}, "phoneNumber", "請輸入電話號碼。"),
    ({"phoneExt": "12a"}, "phoneExt", "分機須為 1–6 位數字。"),
    ({"email": "nobody"}, "email", "請輸入正確的電子郵件。"),
    ({"email": f"{'a' * 95}@x.test"}, "email", "請輸入正確的電子郵件。"),
    ({"addressCity": "市" * 31}, "addressCity", "縣市最多 30 字。"),
    ({"addressDistrict": "區" * 31}, "addressDistrict", "鄉鎮市區最多 30 字。"),
    ({"addressDetail": "路" * 201}, "addressDetail", "地址最多 200 字。"),
    ({"attendanceRequired": False, "attendanceExceptionReason": " "}, "attendanceExceptionReason", "不需打卡時請填寫原因。"),
    ({"attendanceRequired": False, "attendanceExceptionReason": "因" * 101}, "attendanceExceptionReason", "原因最多 100 字。"),
    ({"note": "註" * 1001}, "note", "備註最多 1000 字。"),
]


@pytest.mark.parametrize("changes, field, message", FIELD_RULES)
def test_field_rules(isolated_db, changes, field, message):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    before = conn.execute("SELECT count(*) FROM hr.employee").fetchone()[0]
    assert save(conn, login, create(new_person(unit, options, **changes))) == {
        "status": 400, "error": message, "field": field}
    assert conn.execute("SELECT count(*) FROM hr.employee").fetchone()[0] == before


def test_malformed_requests(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)
    valid = new_person(unit, options)
    missing = dict(valid)
    del missing["note"]
    for employee_input in (
        {**valid, "gender": "X"}, {**valid, "employment": "retired"}, {**valid, "unitId": str(unit)},
        {**valid, "unitId": 1.5}, {**valid, "attendanceRequired": None}, {**valid, "birthDate": "2020-02-30"},
        {**valid, "hireDate": "today"}, {**valid, "name": 7}, missing,
        {key: value for key, value in valid.items() if key != "education"}, {**valid, "licenses": None},
        {**valid, "education": [{"id": None, "school": "合成大學", "major": None}]},
        {**valid, "education": [{"id": "1", "school": "合成大學", "major": None, "highest": False}]},
        {**valid, "education": [{"id": None, "school": 7, "major": None, "highest": False}]},
        {**valid, "education": ["合成大學"]},
        {**valid, "education": [{"id": None, "school": f"校{n}", "major": None, "highest": False} for n in range(21)]},
        {**valid, "licenses": [{"id": None, "licenseTypeId": None, "certificateNo": None, "validFrom": None,
                                "validTo": None}]},
        {**valid, "licenses": [{"id": None, "licenseTypeId": 1.5, "certificateNo": None, "validFrom": None,
                                "validTo": None, "noExpiry": False}]},
        {**valid, "licenses": [{"id": None, "licenseTypeId": None, "certificateNo": None, "validFrom": "2020-02-30",
                                "validTo": None, "noExpiry": False}]},
        {**valid, "licenses": [{"id": None, "licenseTypeId": None, "certificateNo": None, "validFrom": "2020/01/01",
                                "validTo": None, "noExpiry": False}]},
    ):
        assert save(conn, login, create(employee_input)) == SHAPE, employee_input
    assert save(conn, login, {"employeeId": person, "updatedAt": None, "employee": valid}) == SHAPE
    assert save(conn, login, {"employeeId": "1", "updatedAt": None, "employee": valid}) == SHAPE
    assert save(conn, login, {"employee": valid}) == SHAPE
    assert save(conn, login, []) == SHAPE


def test_duplicates_are_rejected(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    identity = national_id()
    address = f"taken.{uuid4().hex[:6]}@example.test"
    code = number()
    holder = placed(conn, unit, options, employee_no=code, national_id=identity, email=address)

    assert save(conn, login, create(new_person(unit, options, employeeNo=code))) == {
        "status": 409, "error": "這個員工編號已有其他員工使用。", "field": "employeeNo"}
    assert save(conn, login, create(new_person(unit, options, nationalId=identity))) == {
        "status": 409, "error": "這個身分證號已登錄在其他員工。", "field": "nationalId"}
    assert save(conn, login, create(new_person(unit, options, email=address.upper()))) == {
        "status": 409, "error": "這個電子郵件已有其他員工使用。", "field": "email"}
    # Keeping one's own address is not a duplicate.
    assert save(conn, login, edit(conn, holder, email=address.upper()))["employee"]["email"] == address


def test_stale_update_is_rejected(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)
    opened = edit(conn, person)

    first = save(conn, login, {**opened, "employee": {**opened["employee"], "note": "先存"}})
    assert first["employee"]["note"] == "先存" and first["employee"]["updatedAt"] != opened["updatedAt"]
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "note": "後存"}}) == STALE
    assert record(conn, person)["note"] == "先存"


def test_unknown_employee(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    missing = conn.execute("SELECT coalesce(max(employee_id), 0) + 1000 FROM hr.employee").fetchone()[0]
    request = {"employeeId": missing, "updatedAt": "2026-01-01T00:00:00+08:00", "employee": new_person(unit, options)}
    assert save(conn, login, request) == {"status": 404, "error": "找不到這位員工，請重新載入。"}


def test_inactive_options_only_kept(isolated_db):
    conn = isolated_db
    _, top, unit, login = editor(conn)
    options = lookups(conn)
    retired_unit = department(conn, top, "retired")
    person = placed(conn, retired_unit, options)
    retired = lookups(conn)
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = CURRENT_DATE WHERE department_id = %s",
                 (retired_unit,))
    conn.execute("UPDATE hr.job_title SET is_active = false WHERE job_title_id IN (%s, %s)", (options["title"], retired["title"]))
    conn.execute("UPDATE hr.job_duty SET is_active = false WHERE job_duty_id = %s", (retired["duty"],))
    conn.execute("UPDATE hr.employment_type SET is_active = false WHERE employment_type_id = %s", (retired["kind"],))

    # The current unit and title stay even though they were retired.
    assert save(conn, login, edit(conn, person, note="保留原值"))["employee"]["note"] == "保留原值"
    for changes, field, message in (
        ({"jobTitleId": retired["title"]}, "jobTitleId", "這個職稱已停用，請改選其他職稱。"),
        ({"jobDutyId": retired["duty"]}, "jobDutyId", "這個職務已停用，請改選其他職務。"),
        ({"employmentTypeId": retired["kind"]}, "employmentTypeId", "這個聘用類別已停用，請改選其他聘用類別。"),
        ({"unitId": unit, "jobTitleId": retired["title"]}, "jobTitleId", "這個職稱已停用，請改選其他職稱。"),
    ):
        assert save(conn, login, edit(conn, person, **changes)) == {"status": 400, "error": message, "field": field}
    moved = placed(conn, unit, lookups(conn))
    assert save(conn, login, edit(conn, moved, unitId=retired_unit)) == {
        "status": 400, "error": "這個單位已停用，請改選其他單位。", "field": "unitId"}
    unknown = conn.execute("SELECT coalesce(max(department_id), 0) + 1000 FROM hr.department").fetchone()[0]
    assert save(conn, login, edit(conn, moved, unitId=unknown)) == {
        "status": 400, "error": "請選擇單位。", "field": "unitId"}


def test_resign_date_follows_status(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options, employment_status="resigned", hire_date=date(2020, 1, 1),
                    resign_date=date(2024, 1, 31), attendance_required=False, attendance_exception_reason="外派")

    saved = save(conn, login, edit(conn, person, employment="active", attendanceRequired=True))["employee"]
    assert (saved["employment"], saved["resignDate"], saved["attendanceExceptionReason"]) == ("active", None, None)
    assert saved["history"][0]["changes"] == [
        {"field": "employment", "before": "resigned", "after": "active"},
        {"field": "resignDate", "before": "2024-01-31", "after": None},
        {"field": "attendanceRequired", "before": False, "after": True},
        {"field": "attendanceExceptionReason", "before": "外派", "after": None},
    ]


def test_unchanged_save_writes_nothing(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options, note="原樣")
    opened = edit(conn, person)

    saved = save(conn, login, {**opened, "employee": {**opened["employee"], "note": " 原樣 "}})["employee"]
    assert saved["updatedAt"] == opened["updatedAt"]
    assert events(conn, person) == [("created", None, [])]


def test_history_records_changes(isolated_db):
    conn = isolated_db
    people, top, unit, login = editor(conn)
    options = lookups(conn)
    other = department(conn, top, "moved")
    moved = lookups(conn)
    person = placed(conn, unit, options, name="舊名", birth_date=date(1980, 1, 1), national_id=national_id())
    names = dict(conn.execute("SELECT department_id, name FROM hr.department WHERE department_id IN (%s, %s, %s)",
                              (top, unit, other)).fetchall())
    titles = dict(conn.execute("SELECT job_title_id, name FROM hr.job_title WHERE job_title_id IN (%s, %s)",
                               (options["title"], moved["title"])).fetchall())

    saved = save(conn, login, edit(conn, person, name="新名", birthDate="1980-02-02", unitId=other,
                                   jobTitleId=moved["title"], attendanceRequired=False,
                                   attendanceExceptionReason="合成原因"))["employee"]
    latest = saved["history"][0]
    assert latest["action"] == "updated" and latest["actor"]["employeeId"] == people["department"]
    assert latest["changes"] == [
        {"field": "name", "before": "舊名", "after": "新名"},
        {"field": "birthDate"},
        {"field": "unit", "before": f"{names[top]}／{names[unit]}", "after": f"{names[top]}／{names[other]}"},
        {"field": "jobTitle", "before": titles[options["title"]], "after": titles[moved["title"]]},
        {"field": "attendanceRequired", "before": True, "after": False},
        {"field": "attendanceExceptionReason", "before": None, "after": "合成原因"},
    ]
    assert "1980-02-02" not in json.dumps(saved["history"])
    assert [entry["action"] for entry in saved["history"]] == ["updated", "created"]
    assert saved["historyTotal"] == 2


def test_direct_changes_have_no_actor(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)

    # A save leaves no actor behind for later statements in the same transaction.
    assert "employee" in save(conn, login, edit(conn, person, note="網頁"))
    conn.execute("UPDATE hr.employee SET note = '資料庫' WHERE employee_id = %s", (person,))
    conn.execute("UPDATE hr.employee SET note = note WHERE employee_id = %s", (person,))
    assert [(action, actor is None) for action, actor, _ in events(conn, person)] == [
        ("created", True), ("updated", False), ("updated", True)]

    # Changes in one transaction share an entry; each commit starts a new one.
    for index in range(55):
        settle(conn)
        conn.execute("UPDATE hr.employee SET phone_ext = %s WHERE employee_id = %s", (str(index), person))
    history = record(conn, person)
    assert history["historyTotal"] == 58 and len(history["history"]) == 50
    assert history["history"][0]["changes"] == [{"field": "phoneExt", "before": "53", "after": "54"}]
    assert history["history"][0]["actor"] is None


def test_overview_options_and_identity_flag(isolated_db):
    conn = isolated_db
    _, top, unit, login = editor(conn)
    options = lookups(conn)
    retired_unit = department(conn, top, "retired")
    retired = lookups(conn)
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = CURRENT_DATE WHERE department_id = %s",
                 (retired_unit,))
    conn.execute("UPDATE hr.job_title SET is_active = false WHERE job_title_id = %s", (retired["title"],))
    admin_login = sign_in(conn, make_admin(conn))

    plain, admin = listing(conn, login), listing(conn, admin_login)
    assert (plain["canEditIdentity"], admin["canEditIdentity"]) == (False, True)
    # A department head chooses among the department and the units below it, the department at the top of the tree.
    units = {entry["id"]: entry for entry in plain["options"]["units"]}
    assert (units[top]["depth"], units[unit]["depth"]) == (0, 1)
    assert units[unit]["parentId"] == top and retired_unit not in units and 1 not in units
    order = [entry["id"] for entry in plain["options"]["units"]]
    assert order.index(top) < order.index(unit)
    everything = {entry["id"]: entry for entry in admin["options"]["units"]}
    assert (everything[1]["depth"], everything[top]["depth"], everything[unit]["depth"]) == (0, 1, 2)
    titles = {entry["id"] for entry in plain["options"]["jobTitles"]}
    assert options["title"] in titles and retired["title"] not in titles
    assert options["duty"] in {entry["id"] for entry in plain["options"]["jobDuties"]}
    assert options["kind"] in {entry["id"] for entry in plain["options"]["employmentTypes"]}


def test_edit_objects_are_private(isolated_db):
    conn = isolated_db
    functions = conn.execute("""
        SELECT p.proname::text, p.prosecdef,
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname) FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.oid IN ('hr.employee_maintenance_save(bytea,jsonb)'::regprocedure,
                        'hr.employee_record_change()'::regprocedure,
                        'hr.employee_change_value(text,jsonb)'::regprocedure,
                        'hr.employee_change_add(integer,text,jsonb)'::regprocedure,
                        'hr.employee_qualification_text(text,jsonb)'::regprocedure,
                        'hr.employee_qualification_change()'::regprocedure,
                        'hr.employee_national_id_valid(text)'::regprocedure)
          AND r.rolname = ANY(%s)
        GROUP BY p.oid, p.proname, p.prosecdef ORDER BY 1
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert functions == [
        ("employee_change_add", False, []),
        ("employee_change_value", False, []),
        ("employee_maintenance_save", True, ["hr_web_pilot"] if pilot else []),
        ("employee_national_id_valid", False, []),
        ("employee_qualification_change", False, []),
        ("employee_qualification_text", False, []),
        ("employee_record_change", False, []),
    ]
    table = conn.execute("""
        SELECT c.relrowsecurity, coalesce(array_agg(r.rolname::text) FILTER (WHERE
          has_table_privilege(r.rolname, c.oid, 'SELECT') OR has_table_privilege(r.rolname, c.oid, 'INSERT')
          OR has_table_privilege(r.rolname, c.oid, 'UPDATE') OR has_table_privilege(r.rolname, c.oid, 'DELETE')), '{}')
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid = 'hr.employee_change_event'::regclass AND r.rolname = ANY(%s) GROUP BY c.relrowsecurity
    """, (list(WEB_ROLES),)).fetchone()
    assert table == (True, [])
    # The check digit follows the ministry's letter table, including old resident permits with a letter second.
    for value, valid in (("A123456789", True), ("A123456788", False), ("a123456789", False), ("Z", False)):
        assert conn.execute("SELECT hr.employee_national_id_valid(%s)", (value,)).fetchone()[0] is valid
    assert conn.execute("SELECT hr.employee_national_id_valid(%s)", (national_id("A", "C"),)).fetchone()[0] is True
