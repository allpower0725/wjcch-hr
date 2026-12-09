"""Exercise the read-only punch roster check with synthetic devices, users, punches and staff in wjcch_db_test."""

from datetime import datetime, timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest

from test_employee_maintenance import WEB_ROLES, department, employee, isolated_db, make_admin, sign_in, token_hash

TAIPEI = ZoneInfo("Asia/Taipei")
CARD_KEYS = {"employeeId", "employeeNo", "name", "unit", "employment", "hireDate", "resignDate"}


def now():
    return datetime.now(TAIPEI)


def today():
    return now().date()


class Floor:
    """Two active synthetic devices, every other device out of use, and helpers for users, punches and staff."""

    def __init__(self, conn):
        self.conn = conn
        self.tag = uuid4().hex[:6]
        self.unit = department(conn, None, "roster check")
        conn.execute("UPDATE hr.punch_device SET is_active = false")
        self.synced = now() - timedelta(hours=1)
        self.a, self.b = (self.device(f"合成卡機{label}") for label in "AB")

    def device(self, name, **fields):
        values = {"serial_no": f"SYN-{uuid4().hex[:10]}", "name": f"{name} {self.tag}", "last_seen_at": now(),
                  "users_synced_at": self.synced, "record_count": 0, "user_count": 0, "clock_offset_seconds": 0,
                  **fields}
        names = ", ".join(values)
        marks = ", ".join(["%s"] * len(values))
        return self.conn.execute(f"INSERT INTO hr.punch_device({names}) VALUES ({marks}) RETURNING punch_device_id",
                                 tuple(values.values())).fetchone()[0]

    def account(self):
        return f"7{uuid4().int % 10**9:09d}"

    def name(self, label):
        return f"{label}{self.tag}"

    def listed(self, device, account, name, deleted=False):
        synced = self.synced - timedelta(days=1) if deleted else self.synced
        self.conn.execute("""
            INSERT INTO hr.punch_device_user(punch_device_id, device_user_no, name, last_synced_at) VALUES (%s, %s, %s, %s)
        """, (device, account, name, synced))

    def punch(self, device, account, days_ago):
        self.conn.execute("""
            INSERT INTO hr.raw_punch(punch_device_id, device_user_no, punched_at, verify_type, punch_state)
            VALUES (%s, %s, %s, 1, 0)
        """, (device, account, now() - timedelta(days=days_ago, minutes=len(account) % 7)))

    def staff(self, label, **fields):
        return employee(self.conn, self.unit, name=self.name(label), **fields)

    def map(self, person, device, account):
        self.conn.execute("""
            INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no) VALUES (%s, %s, %s)
        """, (person, device, account))


def check(conn, function="hr.punch_roster_findings()", *args):
    """Runs a check function in a read-only part of the transaction, so any write would fail."""
    conn.execute("SAVEPOINT read_only")
    conn.execute("SET LOCAL transaction_read_only = on")
    result = conn.execute(f"SELECT {function}", args).fetchone()[0]
    conn.execute("ROLLBACK TO SAVEPOINT read_only")
    return result


def found(result, kind, key=None, value=None):
    items = [item for item in result["findings"] if item["check"] == kind]
    if key is None:
        return items
    return [item for item in items if (item[key]["employeeId"] if key == "employee" else item[key]) == value]


def only(result, kind, key, value):
    items = found(result, kind, key, value)
    assert len(items) == 1, items
    return items[0]


def test_device_status(isolated_db):
    conn = isolated_db
    floor = Floor(conn)
    conn.execute("UPDATE hr.punch_device SET clock_offset_seconds = -59, record_count = 2 WHERE punch_device_id = %s",
                 (floor.a,))
    floor.punch(floor.a, floor.account(), 1)
    floor.punch(floor.a, floor.account(), 2)
    floor.punch(floor.a, floor.account(), 3)
    conn.execute("""
        UPDATE hr.punch_device SET last_seen_at = now() - interval '31 minutes', users_synced_at = now() - interval '27 hours',
          clock_offset_seconds = 75, record_count = 4
        WHERE punch_device_id = %s
    """, (floor.b,))
    floor.punch(floor.b, floor.account(), 1)
    stopped = floor.device("停用卡機", is_active=False, last_seen_at=None)

    result = check(conn)
    assert [device["id"] for device in result["devices"]] == [floor.a, floor.b] and stopped not in result["devices"]
    first = result["devices"][0]
    assert (first["recordCount"], first["savedCount"], first["clockOffset"]) == (2, 3, -59)

    # A device that was cleared holds fewer records than were saved: shown on its card, not listed as a problem.
    device_checks = [(item["check"], item["level"], item["device"]) for item in result["findings"] if "device" in item]
    assert device_checks == [("device_offline", "action", floor.b), ("roster_stale", "action", floor.b),
                             ("clock_drift", "action", floor.b), ("records_pending", "notice", floor.b)]
    assert only(result, "clock_drift", "device", floor.b)["offset"] == 75
    pending = only(result, "records_pending", "device", floor.b)
    assert (pending["recordCount"], pending["savedCount"]) == (4, 1)

    # A device never synced is stale and has no list, so its mappings are not reported as missing from it.
    conn.execute("UPDATE hr.punch_device SET users_synced_at = NULL WHERE punch_device_id = %s", (floor.b,))
    person, account = floor.staff("未同步"), floor.account()
    floor.map(person, floor.a, account)
    floor.map(person, floor.b, account)
    floor.listed(floor.a, account, floor.name("未同步"))
    result = check(conn)
    assert only(result, "roster_stale", "device", floor.b)["usersSyncedAt"] is None
    assert found(result, "missing_on_device", "employee", person) == []


def test_unmapped_accounts(isolated_db):
    conn = isolated_db
    floor = Floor(conn)

    # On a list in an employee's name, the employee without an account; both sides point at each other.
    free, free_account = floor.staff("林小芳"), floor.account()
    for device in (floor.a, floor.b):
        floor.listed(device, free_account, f"林 小芳{floor.tag}")
    floor.punch(floor.a, free_account, 2)

    # In the name of an employee who already holds another account.
    taken, own, other = floor.staff("陳大文"), floor.account(), floor.account()
    floor.map(taken, floor.a, own)
    floor.map(taken, floor.b, own)
    floor.listed(floor.a, own, floor.name("陳大文"))
    floor.listed(floor.b, own, floor.name("陳大文"))
    floor.punch(floor.b, own, 100)
    floor.listed(floor.a, other, floor.name("陳大文"))

    # A character the device could not show matches any character; a name of only such characters matches no one.
    hidden_name = floor.staff("黃碁")
    hidden, unknown = floor.account(), floor.account()
    floor.listed(floor.a, hidden, f"黃?{floor.tag}")
    floor.listed(floor.a, unknown, "?" + chr(65533) + "?")

    # No such employee: used in the last 60 days, or idle.
    recent, idle = floor.account(), floor.account()
    floor.listed(floor.a, recent, floor.name("外包"))
    floor.punch(floor.a, recent, 59)
    floor.listed(floor.a, idle, floor.name("離職者"))
    floor.punch(floor.a, idle, 61)

    # Mapped on one device only: the other device's list holds it unmapped.
    partial_person, partial = floor.staff("張三"), floor.account()
    floor.map(partial_person, floor.a, partial)
    floor.listed(floor.a, partial, floor.name("張三"))
    floor.listed(floor.b, partial, floor.name("張三"))

    # Deleted from the device, or on an inactive device: not on a current list.
    deleted, inactive = floor.account(), floor.account()
    floor.listed(floor.a, deleted, floor.name("刪除"), deleted=True)
    floor.listed(floor.device("停用", is_active=False), inactive, floor.name("停用"))

    result = check(conn)
    item = only(result, "unmapped", "account", free_account)
    assert (item["kind"], item["level"], item["devices"]) == ("same_name", "action", [floor.a, floor.b])
    assert item["names"] == [{"device": floor.a, "name": f"林 小芳{floor.tag}"},
                             {"device": floor.b, "name": f"林 小芳{floor.tag}"}]
    assert item["punches"]["total"] == 1 and item["holders"] == []
    assert [(c["employee"]["employeeId"], c["accounts"]) for c in item["candidates"]] == [(free, [])]
    assert set(item["candidates"][0]["employee"]) == CARD_KEYS
    assert only(result, "no_account", "employee", free)["candidates"] == [
        {"account": free_account, "name": f"林 小芳{floor.tag}", "lastPunchAt": item["punches"]["lastAt"]}]

    item = only(result, "unmapped", "account", other)
    assert item["kind"] == "same_name" and item["punches"] is None and item["devices"] == [floor.a]
    [candidate] = item["candidates"]
    assert candidate["employee"]["employeeId"] == taken and [a["account"] for a in candidate["accounts"]] == [own]
    assert candidate["accounts"][0]["lastPunchAt"] is not None
    assert found(result, "no_account", "employee", taken) == []

    assert [c["employee"]["employeeId"] for c in only(result, "unmapped", "account", hidden)["candidates"]] == [hidden_name]
    item = only(result, "unmapped", "account", unknown)
    assert (item["kind"], item["candidates"]) == ("idle", [])
    assert (only(result, "unmapped", "account", recent)["kind"], only(result, "unmapped", "account", idle)["kind"]) == (
        "recent", "idle")

    item = only(result, "unmapped", "account", partial)
    assert (item["kind"], item["devices"]) == ("partial", [floor.b])
    assert [person["employeeId"] for person in item["holders"]] == [partial_person]
    assert only(result, "split_accounts", "employee", partial_person)["accounts"] == [
        {"device": floor.a, "account": partial}]

    assert found(result, "unmapped", "account", deleted) == found(result, "unmapped", "account", inactive) == []
    assert found(result, "unmapped", "account", own) == []


def test_unattributed_punches(isolated_db):
    conn = isolated_db
    floor = Floor(conn)
    gone, old, holder_account = floor.account(), floor.account(), floor.account()
    floor.punch(floor.a, gone, 3)
    floor.punch(floor.b, gone, 10)
    floor.punch(floor.b, gone, 80)
    floor.punch(floor.a, old, 61)

    # Mapped on device A but punched on device B, which neither lists nor maps it.
    holder = floor.staff("李四")
    floor.map(holder, floor.a, holder_account)
    floor.listed(floor.a, holder_account, floor.name("李四"))
    floor.punch(floor.b, holder_account, 1)

    result = check(conn)
    item = only(result, "unattributed", "account", gone)
    assert (item["level"], item["devices"], item["recent"], item["holders"]) == ("notice", [floor.a, floor.b], 2, [])
    assert found(result, "unattributed", "account", old) == []
    item = only(result, "unattributed", "account", holder_account)
    assert item["devices"] == [floor.b] and [person["employeeId"] for person in item["holders"]] == [holder]


def test_employee_mappings(isolated_db):
    conn = isolated_db
    floor = Floor(conn)

    # Exempt, on leave or resigned employees need no account; an active employee who punches does.
    needs = floor.staff("需打卡")
    exempt = floor.staff("免打卡", attendance_required=False, attendance_exception_reason="院長")
    leave = floor.staff("留停", employment_status="on_leave")
    item = only(check(conn), "no_account", "employee", needs)
    assert (item["level"], item["candidates"]) == ("action", [])
    assert set(item["employee"]) == CARD_KEYS and item["employee"]["unit"] is not None
    assert found(check(conn), "no_account", "employee", exempt) == found(check(conn), "no_account", "employee", leave) == []

    # Listed on one device only.
    missing, missing_account = floor.staff("缺一台"), floor.account()
    floor.map(missing, floor.a, missing_account)
    floor.map(missing, floor.b, missing_account)
    floor.listed(floor.a, missing_account, floor.name("缺一台"))
    floor.listed(floor.b, missing_account, floor.name("缺一台"), deleted=True)

    # Two accounts.
    split, first, second = floor.staff("兩帳號"), floor.account(), floor.account()
    floor.map(split, floor.a, first)
    floor.map(split, floor.b, second)
    for device, account in ((floor.a, first), (floor.b, second)):
        floor.listed(device, account, floor.name("兩帳號"))

    # One account named differently on the two devices.
    differ, differ_account = floor.staff("王五"), floor.account()
    for device, name in ((floor.a, floor.name("王五")), (floor.b, floor.name("王伍"))):
        floor.map(differ, device, differ_account)
        floor.listed(device, differ_account, name)

    # A device name that is another person's, missing, unreadable, or only spaced or full-width differently.
    wrong, wrong_account, owner = floor.staff("郭芷茵"), floor.account(), floor.staff("楊淑貞")
    blank, blank_account = floor.staff("空白"), floor.account()
    unreadable, unreadable_account = floor.staff("罕字"), floor.account()
    spaced, spaced_account = floor.staff("ＡＢ 王"), floor.account()
    for person, account, name in ((wrong, wrong_account, floor.name("楊淑貞")), (blank, blank_account, None),
                                  (unreadable, unreadable_account, "??"),
                                  (spaced, spaced_account, f"AB　王{floor.tag}")):
        for device in (floor.a, floor.b):
            floor.map(person, device, account)
            floor.listed(device, account, name)
    floor.punch(floor.a, wrong_account, 5)

    result = check(conn)
    assert only(result, "missing_on_device", "employee", missing) | {"employee": None} == {
        "check": "missing_on_device", "level": "action", "employee": None, "account": missing_account,
        "devices": [floor.b]}
    assert found(result, "split_accounts", "employee", missing) == []
    assert only(result, "split_accounts", "employee", split)["accounts"] == [
        {"device": floor.a, "account": first}, {"device": floor.b, "account": second}]
    item = only(result, "names_differ", "account", differ_account)
    assert item["names"] == [{"device": floor.a, "name": floor.name("王五")}, {"device": floor.b, "name": floor.name("王伍")}]
    assert [person["employeeId"] for person in item["employees"]] == [differ]
    assert [(i["kind"], i["level"]) for i in found(result, "name_mismatch", "employee", differ)] == [("different", "action")]

    item = only(result, "name_mismatch", "employee", wrong)
    assert (item["kind"], item["level"], item["account"]) == ("different", "action", wrong_account)
    assert [person["employeeId"] for person in item["owners"]] == [owner] and item["lastPunchAt"] is not None
    assert [(i["kind"], i["level"]) for i in found(result, "name_mismatch", "employee", blank)] == [("blank", "notice")]
    assert [(i["kind"], i["level"]) for i in found(result, "name_mismatch", "employee", unreadable)] == [
        ("unreadable", "notice")]
    assert found(result, "name_mismatch", "employee", spaced) == []


def test_hire_and_resignation_dates(isolated_db):
    conn = isolated_db
    floor = Floor(conn)
    hired = today() - timedelta(days=30)
    wrong, reused, veteran = (floor.staff(label, hire_date=hired if label != "老員工" else today() - timedelta(days=200))
                              for label in ("新進", "回任", "老員工"))
    accounts = {person: floor.account() for person in (wrong, reused, veteran)}
    for person, account in accounts.items():
        floor.map(person, floor.a, account)
        floor.listed(floor.a, account, conn.execute("SELECT name FROM hr.employee WHERE employee_id = %s",
                                                    (person,)).fetchone()[0])
    floor.punch(floor.a, accounts[wrong], 60)
    floor.punch(floor.a, accounts[wrong], 45)
    floor.punch(floor.a, accounts[reused], 50)
    floor.punch(floor.a, accounts[reused], 2)
    floor.punch(floor.a, accounts[veteran], 250)

    # A resigned employee's account still on the list, with punches after the resignation date.
    left, left_account = floor.staff("已離職", employment_status="resigned", hire_date=today() - timedelta(days=400),
                                     resign_date=today() - timedelta(days=20)), floor.account()
    old, old_account = floor.staff("早離職", employment_status="resigned", hire_date=today() - timedelta(days=400),
                                   resign_date=today() - timedelta(days=100)), floor.account()
    floor.map(left, floor.a, left_account)
    floor.listed(floor.a, left_account, floor.name("別人"))
    floor.punch(floor.a, left_account, 25)
    floor.punch(floor.a, left_account, 10)
    floor.punch(floor.a, left_account, 5)
    floor.map(old, floor.a, old_account)
    floor.punch(floor.a, old_account, 70)

    result = check(conn)
    item = only(result, "before_hire", "employee", wrong)
    assert (item["level"], item["account"], item["before"], item["since"]) == ("action", accounts[wrong], 2, 0)
    assert item["firstAt"] < item["lastBeforeAt"]
    item = only(result, "before_hire", "employee", reused)
    assert (item["level"], item["before"], item["since"]) == ("notice", 1, 1)
    assert found(result, "before_hire", "employee", veteran) == []

    assert only(result, "resigned_listed", "employee", left)["devices"] == [floor.a]
    item = only(result, "after_resign", "employee", left)
    assert (item["count"], item["account"]) == (2, left_account)
    assert found(result, "after_resign", "employee", old) == found(result, "resigned_listed", "employee", old) == []
    # A resigned employee needs no account and is not checked for names, devices or other accounts.
    for kind in ("no_account", "name_mismatch", "missing_on_device", "split_accounts"):
        assert found(result, kind, "employee", left) == found(result, kind, "employee", old) == []


def test_suggested_account(isolated_db):
    conn = isolated_db
    floor = Floor(conn)
    highest = conn.execute("""
        SELECT max(device_user_no::integer) FROM (
          SELECT device_user_no FROM hr.punch_device_user UNION ALL SELECT device_user_no FROM hr.employee_device_mapping
          UNION ALL SELECT device_user_no FROM hr.raw_punch) AS used
        WHERE device_user_no ~ '^9[0-9]{3}$'
    """).fetchone()[0]
    if highest is not None and highest >= 9990:
        pytest.skip("The isolated database already uses the synthetic account range")
    assert check(conn)["suggestedAccount"] == str((highest or 9000) + 1)

    # Deleted users, mappings and punches on inactive devices still hold their number.
    stopped = floor.device("停用", is_active=False)
    floor.listed(floor.a, "9990", floor.name("刪除"), deleted=True)
    floor.map(floor.staff("對照"), floor.b, "9992")
    floor.punch(stopped, "9993", 400)
    floor.listed(floor.a, "19999", floor.name("長帳號"))
    assert check(conn)["suggestedAccount"] == "9994"
    floor.punch(stopped, "9999", 400)
    assert check(conn)["suggestedAccount"] is None


def test_access_and_privileges(isolated_db):
    conn = isolated_db
    floor = Floor(conn)
    admin = sign_in(conn, make_admin(conn))
    staff = sign_in(conn, floor.staff("一般"))
    assert check(conn, "hr.admin_punch_roster_check(%s)", token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert check(conn, "hr.admin_punch_roster_check(%s)", staff) == {"status": 403, "error": "此功能限系統管理者使用。"}
    result = check(conn, "hr.admin_punch_roster_check(%s)", admin)
    assert set(result) == {"checkedAt", "devices", "suggestedAccount", "findings"}
    assert [device["id"] for device in result["devices"]] == [floor.a, floor.b]

    functions = conn.execute("""
        SELECT p.proname, p.provolatile, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s)
          AND p.proname IN ('punch_name_key', 'punch_roster_findings', 'admin_punch_roster_check')
        GROUP BY p.proname, p.provolatile, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert functions == [
        ("admin_punch_roster_check", "s", True, "hr", ["hr_web_pilot"] if pilot else []),
        ("punch_name_key", "i", False, "hr", []),
        ("punch_roster_findings", "s", False, "hr", []),
    ]
    assert conn.execute("SELECT hr.punch_name_key(%s), hr.punch_name_key(%s), hr.punch_name_key(%s)",
                        ("ＡＢ　王 小明", "  ", None)).fetchone() == ("AB王小明", None, None)
