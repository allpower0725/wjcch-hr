"""Exercise manager assignments and punch accounts in employee maintenance with synthetic staff in wjcch_db_test, and
check that the old ZKTime number stays out of it."""

from datetime import date, datetime, timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest

from test_employee_maintenance import department, hospital, isolated_db, listing, make_admin, sign_in, staff
from test_employee_maintenance_edit import (SHAPE, STALE, create, edit, editor, events, lookups, new_person, placed,
                                            record, save, settle)

TAIPEI = ZoneInfo("Asia/Taipei")
ADMIN_ONLY = {"status": 403, "error": "只有系統管理者可以修改主管職與打卡帳號。"}


def today():
    return datetime.now(TAIPEI).date()


def day(offset):
    return (today() + timedelta(days=offset)).isoformat()


def term(unit, role, start=None, end=None, row=None):
    return {"id": row, "unitId": unit, "role": role, "start": start, "end": end}


def sections(current):
    """The administrator's sections of a record as the form sends them back."""
    return {
        "managerRoles": [{key: item[key] for key in ("id", "unitId", "role", "start", "end")}
                         for item in current["managerRoles"]],
        "punchAccount": current["punchAccount"],
    }


def manage(conn, person, **changes):
    request = edit(conn, person)
    request["employee"] = {**request["employee"], **sections(record(conn, person)), **changes}
    return request


def admin_login(conn):
    hospital(conn)
    return sign_in(conn, make_admin(conn))


def devices(conn, *active):
    """Puts every existing device out of use and adds synthetic ones, in use as given."""
    conn.execute("UPDATE hr.punch_device SET is_active = false")
    return [conn.execute("""
        INSERT INTO hr.punch_device(serial_no, name, is_active) VALUES (%s, %s, %s) RETURNING punch_device_id
    """, (f"SYN-{uuid4().hex[:10]}", f"合成卡機{index}", flag)).fetchone()[0] for index, flag in enumerate(active, 1)]


def accounts(conn, person):
    return conn.execute("""
        SELECT punch_device_id, device_user_no FROM hr.employee_device_mapping WHERE employee_id = %s ORDER BY 1, 2
    """, (person,)).fetchall()


def record_unit(conn, unit):
    name = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (unit,)).fetchone()[0]
    return name


def test_admin_saves_assignments_as_listed(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    person = placed(conn, unit, options)
    other = department(conn, top, "other")
    second = department(conn, top, "second")
    settle(conn)
    opened = initial = manage(conn, person)
    assert opened["employee"]["managerRoles"] == [] and opened["employee"]["punchAccount"] is None

    saved = save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        term(other, "head", day(-10)), term(second, "acting", day(5), day(30))]}})["employee"]
    roles = {item["unitId"]: item for item in saved["managerRoles"]}
    assert (roles[other]["role"], roles[other]["start"], roles[other]["end"]) == ("head", day(-10), None)
    assert (roles[second]["role"], roles[second]["start"], roles[second]["end"]) == ("acting", day(5), day(30))
    assert all(isinstance(item["id"], int) and item["inPolicy"] is False for item in saved["managerRoles"])
    assert saved["updatedAt"] != opened["updatedAt"]

    # The whole save is one entry by the administrator, each assignment shown with its unit path, role and term.
    latest = saved["history"][0]
    assert latest["action"] == "updated" and latest["actor"] is not None
    other_name, second_name, top_name = (record_unit(conn, item) for item in (other, second, top))
    assert latest["changes"] == [
        {"field": "managerRoles", "before": None,
         "after": f"{top_name}／{other_name} 主管（{day(-10).replace('-', '/')} 起）"},
        {"field": "managerRoles", "before": None,
         "after": f"{top_name}／{second_name} 代理主管（{day(5).replace('-', '/')}–{day(30).replace('-', '/')}）"},
    ]

    # Ending one, removing the other: an ended term stays on record but leaves the form, and the rest is deleted.
    settle(conn)
    opened = manage(conn, person)
    kept = {**roles[other], "end": day(-1)}
    saved = save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        {key: kept[key] for key in ("id", "unitId", "role", "start", "end")}]}})["employee"]
    assert saved["managerRoles"] == []
    assert conn.execute("SELECT count(*), max(end_date) FROM hr.department_manager WHERE employee_id = %s",
                        (person,)).fetchone() == (1, today() - timedelta(days=1))
    assert [item["before"] is not None for item in saved["history"][0]["changes"]] == [True, True]

    # A form opened before the assignments changed is stale.
    assert save(conn, login, {**initial, "employee": {**initial["employee"], "note": "後存"}}) == STALE


def test_terms_of_a_unit_do_not_overlap(isolated_db):
    conn = isolated_db
    people, top, unit = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    person = placed(conn, top, options)
    holder = conn.execute("SELECT employee_no, name FROM hr.employee WHERE employee_id = %s",
                          (people["unit"],)).fetchone()

    def attempt(*rows):
        opened = manage(conn, person)
        return save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": list(rows)}})

    # The unit's head holds an open term from no start date, so any term of a head or acting head overlaps it.
    assert attempt(term(unit, "acting", day(10), day(20))) == {
        "status": 409, "error": f"這段期間已有主管：{holder[0]} {holder[1]}。請調整這筆的起迄日，或先填寫對方的迄日。",
        "field": "managerRoles", "index": 0, "part": "start"}
    conn.execute("UPDATE hr.department_manager SET start_date = %s, end_date = %s WHERE employee_id = %s",
                 (day(-100), day(9), people["unit"]))
    assert attempt(term(unit, "acting", day(9)))["error"] == (
        f"這段期間已有主管：{holder[0]} {holder[1]}（{day(-100).replace('-', '/')}–{day(9).replace('-', '/')}）。"
        "請調整這筆的起迄日，或先填寫對方的迄日。")
    assert "employee" in attempt(term(unit, "head", day(10)))

    # A future term blocks an earlier open one too, and two rows of the list cannot overlap either.
    assert attempt(term(unit, "head", day(10)), term(unit, "acting", day(40), day(50))) == {
        "status": 400, "error": "這筆主管職和前面的期間重疊。", "field": "managerRoles", "index": 1, "part": "start"}
    successor = placed(conn, top, options)
    opened = manage(conn, successor)
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        term(unit, "head", day(-5))]}})["error"].startswith("這段期間已有主管：")

    # The hospital has deputies beside its head, any number of them at once, but one person holds a role once.
    assert "employee" in attempt(term(1, "deputy", day(0)))
    assert attempt(term(1, "deputy", day(0)), term(1, "deputy", day(3)))["error"] == "這筆主管職和前面的期間重疊。"


ROLE_RULES = [
    (1, "acting", "這個單位不能指定這個角色。", "role"),
    ("unit", "deputy", "這個單位不能指定這個角色。", "role"),
    (None, "head", "請選擇單位。", "unitId"),
    ("unit", None, "請選擇角色。", "role"),
    ("retired", "head", "這個單位已停用，請改選其他單位。", "unitId"),
]


@pytest.mark.parametrize("unit_key, role, message, part", ROLE_RULES)
def test_role_rules(isolated_db, unit_key, role, message, part):
    conn = isolated_db
    _, top, _ = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    person = placed(conn, top, options)
    retired = department(conn, top, "retired")
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = CURRENT_DATE WHERE department_id = %s",
                 (retired,))
    fresh = department(conn, top, "fresh")
    unit = {"unit": fresh, "retired": retired}.get(unit_key, unit_key)
    opened = manage(conn, person)
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [term(unit, role)]}}) == {
        "status": 400, "error": message, "field": "managerRoles", "index": 0, "part": part}


def test_dates_and_kept_legacy_roles(isolated_db):
    conn = isolated_db
    _, top, _ = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    person = placed(conn, top, options)
    unit = department(conn, top, "legacy")
    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, 'deputy')",
                 (unit, person))
    opened = manage(conn, person)
    legacy = opened["employee"]["managerRoles"][0]
    # A role that no longer fits its unit can stay, with a new term, but cannot be chosen again.
    assert "employee" in save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        {**legacy, "start": day(-30)}]}})
    opened = manage(conn, person)
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        term(unit, "head", day(2), day(1))]}}) == {
        "status": 400, "error": "迄日不能早於起日。", "field": "managerRoles", "index": 0, "part": "end"}
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [
        term(unit, "head", "1899-12-31")]}})["part"] == "start"


def test_assignment_named_by_hospital_settings_is_ended_not_removed(isolated_db):
    conn = isolated_db
    people, top, _ = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    deputy = placed(conn, 1, options)
    row = conn.execute("""
        INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (1, %s, 'deputy')
        RETURNING department_manager_id
    """, (deputy,)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.approval_policy(department_id, case_type, hospital_action, hospital_role, updated_by,
          hospital_manager_id) VALUES (%s, 'roster', 'approve', 'deputy', %s, %s)
    """, (top, people["executive"], row))
    opened = manage(conn, deputy)
    assert opened["employee"]["managerRoles"][0]["id"] == row
    assert record(conn, deputy)["managerRoles"][0]["inPolicy"] is True
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": []}}) == {
        "status": 409, "error": "院級簽核設定使用了要移除的主管職，請改填迄日。", "field": "managerRoles"}
    ended = {**opened["employee"]["managerRoles"][0], "end": day(30)}
    assert save(conn, login, {**opened, "employee": {**opened["employee"], "managerRoles": [ended]}})[
        "employee"]["managerRoles"][0]["end"] == day(30)


def test_only_admins_send_these_sections(isolated_db):
    conn = isolated_db
    _, _, unit, login = editor(conn)
    options = lookups(conn)
    person = placed(conn, unit, options)
    request = manage(conn, person)
    assert save(conn, login, request) == ADMIN_ONLY
    assert save(conn, login, create({**new_person(unit, options), "managerRoles": [],
                                     "punchAccount": None})) == ADMIN_ONLY

    admin = admin_login(conn)
    for missing in ("managerRoles", "punchAccount"):
        partial = {key: value for key, value in request["employee"].items() if key != missing}
        assert save(conn, admin, {**request, "employee": partial}) == SHAPE, missing
    for changes in ({"managerRoles": [term(unit, "head")] * 11}, {"managerRoles": [term(unit, "chief")]},
                    {"punchAccount": 12}, {"punchAccount": "1" * 2001},
                    {"managerRoles": [{**term(unit, "head"), "start": "2026-13-01"}]}):
        assert save(conn, admin, {**request, "employee": {**request["employee"], **changes}}) == SHAPE, changes
    # Rows named by id belong to this employee.
    other = placed(conn, unit, options)
    row = conn.execute("""
        INSERT INTO hr.department_manager(department_id, employee_id, role) VALUES (%s, %s, 'acting')
        RETURNING department_manager_id
    """, (department(conn, unit, "x"), other)).fetchone()[0]
    assert save(conn, admin, {**request, "employee": {**request["employee"], "managerRoles": [
        term(unit, "head", row=row)]}}) == SHAPE


def test_punch_account_on_every_active_device(isolated_db):
    conn = isolated_db
    _, _, unit = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    first, second, retired = devices(conn, True, True, False)
    person = placed(conn, unit, options)
    conn.execute("INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no) VALUES (%s, %s, '0100')",
                 (person, retired))
    settle(conn)

    # Full-width digits and spaces are read as plain digits; the device out of use keeps its own account.
    saved = save(conn, login, manage(conn, person, punchAccount=" ９２６４ "))["employee"]
    assert saved["punchAccount"] == "9264"
    assert accounts(conn, person) == [(first, "9264"), (second, "9264"), (retired, "0100")]
    assert saved["history"][0]["changes"] == [{"field": "punchAccounts", "before": None, "after": "9264"}]

    settle(conn)
    saved = save(conn, login, manage(conn, person, punchAccount="9265"))["employee"]
    assert accounts(conn, person) == [(first, "9265"), (second, "9265"), (retired, "0100")]
    assert saved["history"][0]["changes"] == [{"field": "punchAccounts", "before": "9264", "after": "9265"}]

    # Another employee's account must be removed there first.
    other = placed(conn, unit, options)
    holder = conn.execute("SELECT employee_no, name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()
    assert save(conn, login, manage(conn, other, punchAccount="9265")) == {
        "status": 409, "error": f"打卡帳號 9265 已對應到 {holder[0]} {holder[1]}，請先在該員工的資料中移除。",
        "field": "punchAccount"}
    assert save(conn, login, manage(conn, other, punchAccount="92a5")) == {
        "status": 400, "error": "打卡帳號須為 1–24 位數字。", "field": "punchAccount"}

    # Clearing it removes it from the devices in use only.
    settle(conn)
    saved = save(conn, login, manage(conn, person, punchAccount=None))["employee"]
    assert saved["punchAccount"] is None and accounts(conn, person) == [(retired, "0100")]
    assert saved["history"][0]["changes"] == [{"field": "punchAccounts", "before": "9265", "after": None}]


def test_different_accounts_stay_until_one_replaces_them(isolated_db):
    conn = isolated_db
    _, _, unit = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    first, second = devices(conn, True, True)
    person = placed(conn, unit, options)
    conn.execute("""
        INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no)
        VALUES (%s, %s, '0001'), (%s, %s, '0002')
    """, (person, first, person, second))
    opened = manage(conn, person)
    assert opened["employee"]["punchAccount"] is None
    assert "employee" in save(conn, login, manage(conn, person, note="其他欄位"))
    assert accounts(conn, person) == [(first, "0001"), (second, "0002")]
    assert "employee" in save(conn, login, manage(conn, person, punchAccount="0002"))
    assert accounts(conn, person) == [(first, "0002"), (second, "0002")]


def zktime_number(conn, person):
    return conn.execute("SELECT zk_user_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]


def test_old_zktime_number_stays_out(isolated_db):
    conn = isolated_db
    _, _, unit = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    person = placed(conn, unit, options, zk_user_id=208)
    placed(conn, unit, options, zk_user_id=209)
    assert "zkUserId" not in record(conn, person)

    # A number an earlier page still sends is not read, whether another employee holds it or it is not a number.
    for sent in ("209", "20a"):
        settle(conn)
        saved = save(conn, login, manage(conn, person, zkUserId=sent, note=f"網頁 {sent}"))["employee"]
        assert "zkUserId" not in saved and zktime_number(conn, person) == 208
        assert [item["field"] for item in saved["history"][0]["changes"]] == ["note"]

    # A change made in the database directly stays out of the history.
    settle(conn)
    total = record(conn, person)["historyTotal"]
    conn.execute("UPDATE hr.employee SET zk_user_id = 210 WHERE employee_id = %s", (person,))
    assert record(conn, person)["historyTotal"] == total


def test_create_with_assignments_and_account(isolated_db):
    conn = isolated_db
    _, top, _ = staff(conn)
    options = lookups(conn)
    login = admin_login(conn)
    devices(conn, True)
    unit = department(conn, top, "new")
    # An old ZKTime number an earlier page sends is not saved.
    saved = save(conn, login, create({**new_person(top, options), "managerRoles": [term(unit, "head", day(0))],
                                      "punchAccount": "9300", "zkUserId": "777"}))["employee"]
    assert [(item["unitId"], item["role"]) for item in saved["managerRoles"]] == [(unit, "head")]
    assert saved["punchAccount"] == "9300" and zktime_number(conn, saved["employeeId"]) is None
    assert saved["historyTotal"] == 1
    created = saved["history"][0]
    assert created["action"] == "created"
    assert [item["field"] for item in created["changes"]] == ["managerRoles", "punchAccounts"]


def test_direct_changes_join_the_history_without_actor(isolated_db):
    conn = isolated_db
    _, top, _ = staff(conn)
    options = lookups(conn)
    first, second = devices(conn, True, False)
    person = placed(conn, top, options)
    other = placed(conn, top, options)
    unit = department(conn, top, "direct")
    settle(conn)

    conn.execute("INSERT INTO hr.department_manager(department_id, employee_id, role, start_date) VALUES (%s, %s, 'head', %s)",
                 (unit, person, date(2026, 1, 2)))
    conn.execute("""
        INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no)
        VALUES (%s, %s, '0042'), (%s, %s, '0042')
    """, (person, first, person, second))
    # A change of confirmation time alone is not a change shown.
    conn.execute("UPDATE hr.employee_device_mapping SET confirmed_at = now() WHERE employee_id = %s", (person,))
    latest = record(conn, person)["history"][0]
    unit_name = record_unit(conn, unit)
    top_name = record_unit(conn, top)
    assert (latest["action"], latest["actor"]) == ("updated", None)
    assert latest["changes"] == [
        {"field": "managerRoles", "before": None, "after": f"{top_name}／{unit_name} 主管（2026/01/02 起）"},
        {"field": "punchAccounts", "before": None, "after": "0042"},
        {"field": "punchAccounts", "before": None, "after": "0042（合成卡機2）"},
    ]

    # A row moved to someone else leaves one and reaches the other.
    settle(conn)
    conn.execute("UPDATE hr.department_manager SET employee_id = %s WHERE employee_id = %s", (other, person))
    assert record(conn, person)["history"][0]["changes"] == [
        {"field": "managerRoles", "before": f"{top_name}／{unit_name} 主管（2026/01/02 起）", "after": None}]
    assert record(conn, other)["history"][0]["changes"] == [
        {"field": "managerRoles", "before": None, "after": f"{top_name}／{unit_name} 主管（2026/01/02 起）"}]
    assert [action for action, _, _ in events(conn, other)] == ["created", "updated"]


def test_overview_options_for_admins_only(isolated_db):
    conn = isolated_db
    people, top, unit, login = editor(conn)
    options = lookups(conn)
    first, retired = devices(conn, True, False)
    person = placed(conn, unit, options)
    conn.execute("INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no) VALUES (%s, %s, '7001')",
                 (person, first))
    conn.execute("""
        INSERT INTO hr.punch_device_user(punch_device_id, device_user_no, name, last_synced_at)
        VALUES (%s, '7001', ' 合成甲 ', now()), (%s, '7002', '合成乙', now()), (%s, '7003', '合成丙', now())
    """, (first, first, retired))
    conn.execute("""
        INSERT INTO hr.raw_punch(punch_device_id, device_user_no, punched_at, verify_type, punch_state)
        VALUES (%s, '7001', '2026-03-04 23:30+08', 1, 0), (%s, '7001', '2026-05-01 08:00+08', 1, 0),
               (%s, '7009', '2026-06-01 08:00+08', 1, 0)
    """, (first, first, first))

    assert "admin" not in listing(conn, login)["options"]
    admin = listing(conn, admin_login(conn))["options"]["admin"]
    assert admin["devices"] == [{"id": first, "name": "合成卡機1"}]
    holder = conn.execute("SELECT employee_no, name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()
    assert admin["accounts"] == [{"account": "7001", "employeeId": person, "employeeNo": holder[0], "name": holder[1]}]
    assert admin["deviceUsers"] == [
        {"account": "7001", "listed": True, "names": ["合成甲"], "firstPunch": "2026-03-04"},
        {"account": "7002", "listed": True, "names": ["合成乙"], "firstPunch": None},
        {"account": "7009", "listed": False, "names": [], "firstPunch": "2026-06-01"},
    ]
    heads = {item["unitId"]: item for item in admin["managers"]}
    assert heads[unit]["employeeId"] == people["unit"] and heads[top]["role"] == "head"
    assert 1 not in heads  # the hospital's deputy is not a head term


def test_history_triggers_are_installed(isolated_db):
    conn = isolated_db
    triggers = conn.execute("""
        SELECT c.relname::text, t.tgname::text, p.proname::text FROM pg_trigger AS t
        JOIN pg_class AS c ON c.oid = t.tgrelid JOIN pg_proc AS p ON p.oid = t.tgfoid
        WHERE t.tgname IN ('trg_department_manager_change', 'trg_employee_device_mapping_change') ORDER BY 1
    """).fetchall()
    assert triggers == [("department_manager", "trg_department_manager_change", "employee_manager_change"),
                        ("employee_device_mapping", "trg_employee_device_mapping_change", "employee_punch_account_change")]
    for role in ("hr_web_pilot", "hr_collector"):
        exists = conn.execute("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %s)", (role,)).fetchone()[0]
        if exists:
            assert not conn.execute("SELECT has_function_privilege(%s, 'hr.employee_manager_change()', 'EXECUTE')",
                                    (role,)).fetchone()[0]
