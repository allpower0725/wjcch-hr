"""Exercise the scope of employee maintenance and the education and license lists with synthetic staff in wjcch_db_test."""

from uuid import uuid4

import pytest

from test_employee_maintenance import (FEATURE, assign, department, detail, isolated_db, listing, make_admin, sign_in,
                                       staff)
from test_employee_maintenance_edit import (SHAPE, STALE, create, edit, editor, events, lookups, new_person, placed,
                                            record, save, settle)

OUTSIDE = {"status": 404, "error": "找不到這位員工，請重新載入。"}


def grant(conn, person, admin):
    conn.execute("""
        INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
        VALUES (%s, %s, %s, 'synthetic grant')
    """, (FEATURE, person, admin))


def seen(result):
    return {entry["employeeId"] for entry in result["employees"]}


def license_type(conn):
    name = f"合成證照{uuid4().hex[:6]}"
    return conn.execute("INSERT INTO hr.license_type(name) VALUES (%s) RETURNING license_type_id", (name,)).fetchone()[0], name


def school(name, major=None, highest=False, row=None):
    return {"id": row, "school": name, "major": major, "highest": highest}


def held(kind, number=None, start=None, end=None, forever=False, row=None):
    return {"id": row, "licenseTypeId": kind, "certificateNo": number, "validFrom": start, "validTo": end,
            "noExpiry": forever}


def resend(opened, **changes):
    return {**opened, "employee": {**opened["employee"], **changes}}


def test_department_head_works_on_own_department(isolated_db):
    conn = isolated_db
    people, top, unit, login = editor(conn)
    options = lookups(conn)
    sibling = department(conn, 1, "sibling")
    below = department(conn, unit, "below")
    inside = placed(conn, below, options)
    outside = placed(conn, sibling, options)

    result = listing(conn, login)
    assert {people["department"], people["unit"], people["employee"], inside} <= seen(result)
    assert outside not in seen(result) and people["executive"] not in seen(result)
    # The filter's tree starts at the department, which keeps its real parent.
    units = {entry["id"]: entry for entry in result["units"]}
    assert (units[top]["depth"], units[top]["parentId"]) == (0, 1)
    assert (units[unit]["depth"], units[below]["depth"]) == (1, 2)
    assert 1 not in units and sibling not in units
    assert sibling not in {entry["id"] for entry in result["options"]["units"]}

    # Someone outside reads as missing, and cannot be saved either.
    assert detail(conn, login, outside) == OUTSIDE
    assert detail(conn, login, people["executive"]) == OUTSIDE
    assert detail(conn, login, inside)["employee"]["employeeId"] == inside
    assert save(conn, login, edit(conn, outside, note="越權")) == OUTSIDE
    assert record(conn, outside)["note"] is None


def test_hospital_managers_and_admins_see_everyone(isolated_db):
    conn = isolated_db
    people, _, _ = staff(conn)
    options = lookups(conn)
    elsewhere = placed(conn, department(conn, 1, "elsewhere"), options)
    detached = placed(conn, department(conn, None, "detached"), options)
    admin = make_admin(conn)

    hospital = seen(listing(conn, sign_in(conn, people["executive"])))
    assert {elsewhere, people["employee"], people["executive"]} <= hospital and detached not in hospital
    assert {elsewhere, detached, people["employee"], admin} <= seen(listing(conn, sign_in(conn, admin)))


def test_granted_employee_works_on_own_unit(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    options = lookups(conn)
    grant(conn, people["employee"], make_admin(conn))
    login = sign_in(conn, people["employee"])
    below = placed(conn, department(conn, unit, "below"), options)
    above = placed(conn, top, options)

    result = listing(conn, login)
    assert {people["employee"], people["unit"], below} <= seen(result)
    assert above not in seen(result) and people["department"] not in seen(result)
    assert [entry["depth"] for entry in result["units"] if entry["id"] == unit] == [0]
    assert detail(conn, login, above) == OUTSIDE


def test_managed_units_join_the_scope(isolated_db):
    conn = isolated_db
    people, top, unit, login = editor(conn)
    options = lookups(conn)
    acting = department(conn, 1, "acting")
    ended = department(conn, 1, "ended")
    covered = placed(conn, department(conn, acting, "covered"), options)
    former = placed(conn, ended, options)
    assign(conn, acting, people["department"], "acting")
    conn.execute("""
        INSERT INTO hr.department_manager(department_id, employee_id, role, start_date, end_date)
        VALUES (%s, %s, 'head', DATE '2020-01-01', DATE '2021-01-01')
    """, (ended, people["department"]))

    result = listing(conn, login)
    assert covered in seen(result) and former not in seen(result)
    depths = {entry["id"]: entry["depth"] for entry in result["options"]["units"]}
    assert (depths[top], depths[acting]) == (0, 0) and ended not in depths
    # Moving someone between the two branches stays within the scope.
    assert save(conn, login, edit(conn, covered, unitId=unit))["employee"]["unitId"] == unit


def test_units_outside_scope_are_refused(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    sibling = department(conn, 1, "sibling")
    person = placed(conn, unit, options)
    refused = {"status": 403, "error": "只能選擇管理範圍內的單位。", "field": "unitId"}

    assert save(conn, login, create(new_person(sibling, options))) == refused
    assert save(conn, login, create(new_person(1, options))) == refused
    assert save(conn, login, edit(conn, person, unitId=sibling)) == refused
    assert record(conn, person)["unitId"] == unit


def test_only_admins_move_themselves(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    options = lookups(conn)
    complete = {"jobTitleId": options["title"], "jobDutyId": options["duty"], "employmentTypeId": options["kind"],
                "gender": "F"}
    assert save(conn, login, edit(conn, people["department"], unitId=unit, **complete)) == {
        "status": 403, "error": "不能變更自己的單位。", "field": "unitId"}

    admin = make_admin(conn)
    elsewhere = department(conn, 1, "elsewhere")
    moved = save(conn, sign_in(conn, admin), edit(conn, admin, unitId=elsewhere, **complete))
    assert moved["employee"]["unitId"] == elsewhere


def test_create_with_education_and_licenses(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    options = lookups(conn)
    kind, name = license_type(conn)

    saved = save(conn, login, create(new_person(
        unit, options,
        education=[school(" 合成大學 ", " ", True), school("合成高中", "普通科")],
        licenses=[held(kind, " ＡＢ－１２３ ", "2020-01-01", "2030-01-01", True)])))["employee"]
    assert sorted((e["school"], e["major"], e["highest"]) for e in saved["education"]) == [
        ("合成大學", None, True), ("合成高中", "普通科", False)]
    assert saved["education"][0]["highest"] is True
    entry = saved["licenses"][0]
    # A license without expiry keeps no end date, and full-width characters count as the plain ones.
    assert (entry["licenseTypeId"], entry["certificateNo"], entry["validFrom"], entry["validTo"], entry["noExpiry"]) == (
        kind, "AB-123", "2020-01-01", None, True)

    # Creating with lists is still one entry, by the editor.
    assert saved["historyTotal"] == 1
    created = saved["history"][0]
    assert (created["action"], created["actor"]["employeeId"]) == ("created", people["department"])
    assert created["changes"] == [
        {"field": "education", "before": None, "after": "合成大學（最高學歷）"},
        {"field": "education", "before": None, "after": "合成高中 普通科"},
        {"field": "licenses", "before": None, "after": f"{name} 證號 AB-123 2020/01/01–無期限"},
    ]


def test_lists_are_saved_as_sent(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    options = lookups(conn)
    kind, kind_name = license_type(conn)
    other, other_name = license_type(conn)
    person = placed(conn, unit, options)
    conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
        VALUES (%s, '合成高中', NULL, true), (%s, '合成專科', '護理科', false), (%s, '合成國中', NULL, false)
    """, (person,) * 3)
    conn.execute("""
        INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to, has_no_expiry)
        VALUES (%s, %s, 'OLD-1', DATE '2020-01-01', DATE '2022-12-31', false), (%s, %s, NULL, NULL, NULL, false)
    """, (person, kind, person, other))
    settle(conn)
    opened = edit(conn, person)
    education = {item["school"]: item for item in opened["employee"]["education"]}
    licenses = {item["licenseTypeId"]: item for item in opened["employee"]["licenses"]}

    # 合成專科 takes 最高學歷 from 合成高中, 合成國中 and the second license go, 合成大學 comes, the first license changes.
    saved = save(conn, login, resend(
        opened, note="合成備註",
        education=[{**education["合成專科"], "highest": True}, {**education["合成高中"], "highest": False},
                   school("合成大學", "護理學系")],
        licenses=[{**licenses[kind], "certificateNo": "NEW-1", "validTo": "2025-12-31"}]))["employee"]
    rows = {item["school"]: item for item in saved["education"]}
    assert set(rows) == {"合成專科", "合成高中", "合成大學"}
    assert saved["education"][0]["school"] == "合成專科" and rows["合成專科"]["highest"] is True
    assert rows["合成專科"]["id"] == education["合成專科"]["id"] and rows["合成高中"]["highest"] is False
    assert [(item["id"], item["certificateNo"], item["validTo"]) for item in saved["licenses"]] == [
        (licenses[kind]["id"], "NEW-1", "2025-12-31")]
    assert saved["updatedAt"] != opened["updatedAt"]

    # The whole save is one entry: the employee's own fields first, then each list in the order it was written.
    assert saved["historyTotal"] == 2
    latest = saved["history"][0]
    assert (latest["action"], latest["actor"]["employeeId"]) == ("updated", people["department"])
    assert latest["changes"] == [
        {"field": "note", "before": None, "after": "合成備註"},
        {"field": "education", "before": "合成國中", "after": None},
        {"field": "education", "before": "合成高中（最高學歷）", "after": "合成高中"},
        {"field": "education", "before": "合成專科 護理科", "after": "合成專科 護理科（最高學歷）"},
        {"field": "education", "before": None, "after": "合成大學 護理學系"},
        {"field": "licenses", "before": other_name, "after": None},
        {"field": "licenses", "before": f"{kind_name} 證號 OLD-1 2020/01/01–2022/12/31",
         "after": f"{kind_name} 證號 NEW-1 2020/01/01–2025/12/31"},
    ]


def test_list_changes_alone_update_the_record(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)
    conn.execute("INSERT INTO hr.employee_education(employee_id, school_name) VALUES (%s, '合成大學')", (person,))
    settle(conn)
    opened = edit(conn, person)

    # Sending the same lists back writes nothing.
    same = save(conn, login, opened)["employee"]
    assert same["updatedAt"] == opened["updatedAt"] and len(events(conn, person)) == 1

    # A list change alone moves the record's version, so a form opened before it is stale.
    first = save(conn, login, resend(opened, education=[]))["employee"]
    assert first["education"] == [] and first["updatedAt"] != opened["updatedAt"]
    assert save(conn, login, resend(opened, note="後存")) == STALE
    assert record(conn, person)["note"] is None


EDUCATION_RULES = [
    ([school(" ")], 0, "school", "請輸入學校名稱。"),
    ([school("校" * 101)], 0, "school", "學校名稱最多 100 字。"),
    ([school("合成大學", "系" * 101)], 0, "major", "科系最多 100 字。"),
    ([school("合成大學"), school(" 合成大學 ", " ")], 1, "school", "這筆學歷和前面的重複。"),
    ([school("合成大學", "護理學系"), school("合成大學", "護理學系", True)], 1, "school", "這筆學歷和前面的重複。"),
    ([school("合成大學", highest=True), school("合成高中", highest=True)], 1, "highest", "只能指定一筆最高學歷。"),
]


@pytest.mark.parametrize("education, index, part, message", EDUCATION_RULES)
def test_education_rules(isolated_db, education, index, part, message):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    assert save(conn, login, create(new_person(unit, options, education=education))) == {
        "status": 400, "error": message, "field": "education", "index": index, "part": part}


LICENSE_RULES = [
    ([held(None)], 0, "licenseTypeId", "請選擇證照種類。"),
    ([held("unknown")], 0, "licenseTypeId", "請選擇證照種類。"),
    ([held("kind", "號" * 101)], 0, "certificateNo", "證號最多 100 字。"),
    ([held("kind", start="1899-12-31")], 0, "validFrom", "請輸入 1900 年以後的日期。"),
    ([held("kind", end="1899-12-31")], 0, "validTo", "請輸入 1900 年以後的日期。"),
    ([held("kind", start="2024-01-02", end="2024-01-01")], 0, "validTo", "迄日不能早於起日。"),
    ([held("kind", "A-1", "2024-01-01"), held("kind", "A-2", "2024-01-01")], 1, "licenseTypeId", "這張證照和前面的重複。"),
    ([held("kind"), held("kind", "A-2")], 1, "licenseTypeId", "這張證照和前面的重複。"),
]


@pytest.mark.parametrize("licenses, index, part, message", LICENSE_RULES)
def test_license_rules(isolated_db, licenses, index, part, message):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    kind, _ = license_type(conn)
    unknown = conn.execute("SELECT coalesce(max(license_type_id), 0) + 1000 FROM hr.license_type").fetchone()[0]
    sent = [{**item, "licenseTypeId": {"kind": kind, "unknown": unknown}.get(item["licenseTypeId"])} for item in licenses]
    assert save(conn, login, create(new_person(unit, options, licenses=sent))) == {
        "status": 400, "error": message, "field": "licenses", "index": index, "part": part}


def test_retired_license_type_is_only_kept(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    retired, _ = license_type(conn)
    person = placed(conn, unit, options)
    conn.execute("INSERT INTO hr.employee_license(employee_id, license_type_id) VALUES (%s, %s)", (person, retired))
    conn.execute("UPDATE hr.license_type SET is_active = false WHERE license_type_id = %s", (retired,))
    assert retired not in {entry["id"] for entry in listing(conn, login)["options"]["licenseTypes"]}

    opened = edit(conn, person)
    kept = opened["employee"]["licenses"][0]
    saved = save(conn, login, resend(opened, licenses=[{**kept, "certificateNo": "K-1"}]))["employee"]
    assert [(item["licenseTypeId"], item["certificateNo"]) for item in saved["licenses"]] == [(retired, "K-1")]

    opened = edit(conn, person)
    added = held(retired, start="2024-01-01")
    assert save(conn, login, resend(opened, licenses=opened["employee"]["licenses"] + [added])) == {
        "status": 400, "error": "這個證照種類已停用，請改選其他種類。", "field": "licenses", "index": 1,
        "part": "licenseTypeId"}
    current, _ = license_type(conn)
    swapped = {**opened["employee"]["licenses"][0], "licenseTypeId": current}
    assert save(conn, login, resend(opened, licenses=[swapped]))["employee"]["licenses"][0]["licenseTypeId"] == current
    back = edit(conn, person)
    assert save(conn, login, resend(back, licenses=[{**back["employee"]["licenses"][0], "licenseTypeId": retired}])) == {
        "status": 400, "error": "這個證照種類已停用，請改選其他種類。", "field": "licenses", "index": 0,
        "part": "licenseTypeId"}


def test_rows_must_belong_to_the_employee(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    kind, _ = license_type(conn)
    person = placed(conn, unit, options)
    other = placed(conn, unit, options)
    mine = conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name) VALUES (%s, '合成大學') RETURNING employee_education_id
    """, (person,)).fetchone()[0]
    theirs = conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name) VALUES (%s, '合成高中') RETURNING employee_education_id
    """, (other,)).fetchone()[0]
    license_row = conn.execute("""
        INSERT INTO hr.employee_license(employee_id, license_type_id) VALUES (%s, %s) RETURNING employee_license_id
    """, (other, kind)).fetchone()[0]

    opened = edit(conn, person)
    for changes in (
        {"education": [school("合成高中", row=theirs)]},
        {"education": [school("合成大學", row=mine), school("合成專科", row=mine)]},
        {"licenses": [held(kind, row=license_row)]},
    ):
        assert save(conn, login, resend(opened, **changes)) == SHAPE, changes
    assert save(conn, login, create(new_person(unit, options, education=[school("合成大學", row=mine)]))) == SHAPE
    assert [item["id"] for item in record(conn, other)["education"]] == [theirs]


def test_direct_list_changes_have_no_actor(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)
    other = placed(conn, unit, options)
    settle(conn)

    # Statements of one transaction share an entry, and a write that changes nothing shown adds nothing.
    conn.execute("INSERT INTO hr.employee_education(employee_id, school_name, is_highest) VALUES (%s, '合成大學', true)",
                 (person,))
    conn.execute("UPDATE hr.employee_education SET major_name = '護理學系' WHERE employee_id = %s", (person,))
    conn.execute("UPDATE hr.employee_education SET updated_at = updated_at WHERE employee_id = %s", (person,))
    latest = record(conn, person)["history"][0]
    assert (latest["action"], latest["actor"]) == ("updated", None)
    assert latest["changes"] == [
        {"field": "education", "before": None, "after": "合成大學（最高學歷）"},
        {"field": "education", "before": "合成大學（最高學歷）", "after": "合成大學 護理學系（最高學歷）"},
    ]

    # A save after them in the same transaction is its own entry, and a change after the save is not the editor's.
    assert "employee" in save(conn, login, edit(conn, person, note="網頁"))
    conn.execute("UPDATE hr.employee_education SET is_highest = false WHERE employee_id = %s", (person,))
    assert [(action, actor is None) for action, actor, _ in events(conn, person)] == [
        ("created", True), ("updated", True), ("updated", False), ("updated", True)]

    # A row moved to someone else leaves one and reaches the other.
    settle(conn)
    conn.execute("UPDATE hr.employee_education SET employee_id = %s WHERE employee_id = %s", (other, person))
    assert record(conn, person)["history"][0]["changes"] == [
        {"field": "education", "before": "合成大學 護理學系", "after": None}]
    assert record(conn, other)["history"][0]["changes"] == [
        {"field": "education", "before": None, "after": "合成大學 護理學系"}]


def test_change_history_marks_transactions(isolated_db):
    conn = isolated_db
    column = conn.execute("""
        SELECT format_type(a.atttypid, a.atttypmod), pg_get_expr(d.adbin, d.adrelid)
        FROM pg_attribute AS a LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'hr.employee_change_event'::regclass AND a.attname = 'transaction_id'
    """).fetchone()
    assert column == ("xid8", "pg_current_xact_id()")
    triggers = conn.execute("""
        SELECT c.relname::text, t.tgname::text FROM pg_trigger AS t JOIN pg_class AS c ON c.oid = t.tgrelid
        WHERE t.tgfoid = 'hr.employee_qualification_change()'::regprocedure ORDER BY 1
    """).fetchall()
    assert triggers == [("employee_education", "trg_employee_education_change"),
                        ("employee_license", "trg_employee_license_change")]
    assert conn.execute("SELECT description FROM hr.access_feature WHERE feature_key = %s", (FEATURE,)).fetchone()[0] == (
        "新增與編輯所屬單位員工的資料")
