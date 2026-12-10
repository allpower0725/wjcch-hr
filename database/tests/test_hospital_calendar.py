"""Exercise the hospital calendar's reading, holiday editing and history with synthetic staff in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier
from zoneinfo import ZoneInfo

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_employee_maintenance import (WEB_ROLES, connection, department, employee, isolated_db, make_admin, sign_in,
                                       staff, token_hash)

FEATURE = "hospital_calendar"
TAIPEI = ZoneInfo("Asia/Taipei")
GENERIC = {"status": 422, "error": "無法辨識要儲存的內容，請重新載入。"}
FORBIDDEN = {"status": 403, "error": "您沒有編輯全院行事曆的權限。"}
STALE = {"status": 409, "error": "這筆事項已被他人修改，請重新載入。"}
GONE = {"status": 404, "error": "找不到這筆事項，可能已被刪除，請重新載入。"}
BAD_IMPORT = {"status": 422, "error": "預填的節日資料有誤，請重新載入。"}


@pytest.fixture
def calendar_db(isolated_db):
    """The isolated transaction with no calendar entries left from browser checks; everything rolls back afterwards."""
    isolated_db.execute("DELETE FROM hr.calendar_entry_change")
    isolated_db.execute("DELETE FROM hr.calendar_entry")
    return isolated_db


def overview(conn, login, month="2027-02"):
    return conn.execute("SELECT hr.calendar_overview(%s, %s::date)", (login, month + "-01")).fetchone()[0]


def change(conn, login, **request):
    request.setdefault("month", "2027-02")
    return conn.execute("SELECT hr.calendar_change(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def save_holiday(conn, login, title, date, entry_id=None, revision=None, **request):
    return change(conn, login, action="save", **request,
                  entry={"id": entry_id, "revision": revision, "kind": "holiday", "title": title, "startDate": date})


def holiday(result, date):
    return next((item for item in result["holidays"] if item["date"] == date), None)


def admin_login(conn):
    person = make_admin(conn)
    return person, sign_in(conn, person)


def name_of(conn, person):
    return conn.execute("SELECT name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]


def test_overview_requires_sign_in_and_valid_month(calendar_db):
    conn = calendar_db
    assert overview(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    login = sign_in(conn, employee(conn, department(conn, None)))
    for month in ("2019-12-01", "2051-01-01", "2027-02-02"):
        assert conn.execute("SELECT hr.calendar_overview(%s, %s::date)", (login, month)).fetchone()[0] == {
            "status": 400, "error": "查詢的月份有誤。"}, month
    result = overview(conn, login)
    assert result == {"month": "2027-02", "today": datetime.now(TAIPEI).date().isoformat(), "canEdit": False,
                      "holidays": [], "entries": []}


def test_anyone_signed_in_can_view(calendar_db):
    conn = calendar_db
    admin, login = admin_login(conn)
    plain = employee(conn, department(conn, None))
    plain_login = sign_in(conn, plain)
    save_holiday(conn, login, "小年夜", "2027-02-04")

    seen = overview(conn, plain_login)
    assert seen["canEdit"] is False
    assert [set(item) for item in seen["holidays"]] == [{"id", "date", "title"}]
    conn.execute("UPDATE hr.employee SET employment_status = 'on_leave' WHERE employee_id = %s", (plain,))
    assert overview(conn, plain_login)["holidays"][0]["title"] == "小年夜"

    edited = overview(conn, login)
    assert edited["canEdit"] is True
    assert edited["holidays"][0]["updatedBy"] == name_of(conn, admin)
    assert edited["holidays"][0]["revision"] == 1


def test_edit_access_follows_feature_access(calendar_db):
    conn = calendar_db
    people, _, _ = staff(conn)
    admin, login = admin_login(conn)
    logins = {name: sign_in(conn, person) for name, person in people.items()}

    for day, name in enumerate(("executive", "department"), start=1):
        assert "status" not in save_holiday(conn, logins[name], f"{name} 節日", f"2027-03-0{day}"), name
    assert "status" not in save_holiday(conn, login, "管理者節日", "2027-03-03")
    for name in ("unit", "employee"):
        assert save_holiday(conn, logins[name], "不可", "2027-03-09") == FORBIDDEN
        assert overview(conn, logins[name])["canEdit"] is False

    conn.execute("""
        INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
        VALUES (%s, %s, %s, '行事曆指定')
    """, (FEATURE, people["employee"], admin))
    assert "status" not in save_holiday(conn, logins["employee"], "指定節日", "2027-03-04")

    conn.execute("UPDATE hr.employee SET employment_status = 'on_leave' WHERE employee_id = %s", (people["executive"],))
    assert save_holiday(conn, logins["executive"], "留停", "2027-03-05") == FORBIDDEN
    conn.execute("""
        UPDATE hr.employee SET employment_status = 'resigned', resign_date = CURRENT_DATE WHERE employee_id = %s
    """, (people["employee"],))
    assert save_holiday(conn, logins["employee"], "離職", "2027-03-06") == {"status": 401, "error": "請重新登入。"}


def test_feature_is_registered(calendar_db):
    assert calendar_db.execute("""
        SELECT title, description, default_levels, allow_grant, sort_order FROM hr.access_feature WHERE feature_key = %s
    """, (FEATURE,)).fetchone() == (
        "全院行事曆維護", "新增與編輯全院行事曆的節日、活動與公告", ["executive", "department", "admin"], True, 20)


@pytest.mark.parametrize(("request_fields", "expected"), [
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": " 　", "startDate": "2027-02-04"}},
     {"status": 422, "field": "title", "error": "請填寫節日名稱，最多 20 字。"}),
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": "節" * 21, "startDate": "2027-02-04"}},
     {"status": 422, "field": "title", "error": "請填寫節日名稱，最多 20 字。"}),
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": 5, "startDate": "2027-02-04"}},
     {"status": 422, "field": "title", "error": "請填寫節日名稱，最多 20 字。"}),
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": "節日", "startDate": ""}},
     {"status": 422, "field": "startDate", "error": "請選擇日期。"}),
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": "節日", "startDate": "2027-02-30"}},
     {"status": 422, "field": "startDate", "error": "請選擇日期。"}),
    ({"entry": {"id": None, "revision": None, "kind": "holiday", "title": "節日", "startDate": "2051-01-01"}},
     {"status": 422, "field": "startDate", "error": "日期須在 2020 至 2050 年之間。"}),
    ({"entry": {"id": None, "revision": None, "kind": "event", "title": "活動", "startDate": "2027-02-04"}},
     {"status": 422, "error": "目前只能編輯節日。"}),
    ({"entry": {"id": None, "revision": None, "kind": "other", "title": "節日", "startDate": "2027-02-04"}}, GENERIC),
    ({"entry": {"id": 1, "revision": None, "kind": "holiday", "title": "節日", "startDate": "2027-02-04"}}, GENERIC),
    ({"entry": {"id": "1", "revision": 1, "kind": "holiday", "title": "節日", "startDate": "2027-02-04"}}, GENERIC),
    ({"entry": "holiday"}, GENERIC),
    ({"month": "2027-13", "entry": {"id": None, "revision": None, "kind": "holiday", "title": "節日",
                                    "startDate": "2027-02-04"}}, GENERIC),
    ({"month": "2051-01", "entry": {"id": None, "revision": None, "kind": "holiday", "title": "節日",
                                    "startDate": "2027-02-04"}}, GENERIC),
    ({"action": "unknown"}, GENERIC),
])
def test_holiday_save_rules(calendar_db, request_fields, expected):
    conn = calendar_db
    _, login = admin_login(conn)
    assert change(conn, login, **{"action": "save", **request_fields}) == expected
    assert conn.execute("SELECT count(*) FROM hr.calendar_entry").fetchone()[0] == 0


def test_holiday_lifecycle(calendar_db):
    conn = calendar_db
    admin, login = admin_login(conn)
    created = holiday(save_holiday(conn, login, "　小年夜 ", "2027-02-04"), "2027-02-04")
    assert (created["title"], created["revision"], created["updatedBy"]) == ("小年夜", 1, name_of(conn, admin))

    moved = save_holiday(conn, login, "小年夜（調整）", "2027-02-03", created["id"], 1)
    assert holiday(moved, "2027-02-04") is None
    assert (holiday(moved, "2027-02-03")["title"], holiday(moved, "2027-02-03")["revision"]) == ("小年夜（調整）", 2)
    # Saving the same values again changes nothing.
    again = save_holiday(conn, login, "小年夜（調整）", "2027-02-03", created["id"], 2)
    assert holiday(again, "2027-02-03")["revision"] == 2

    # The month lists every holiday of its year, and only of its year.
    save_holiday(conn, login, "行憲紀念日", "2027-12-25")
    assert [item["date"] for item in overview(conn, login)["holidays"]] == ["2027-02-03", "2027-12-25"]
    assert overview(conn, login, "2028-01")["holidays"] == []

    removed = change(conn, login, action="delete", id=created["id"], revision=2)
    assert holiday(removed, "2027-02-03") is None
    assert conn.execute("""
        SELECT deleted_at IS NOT NULL, deleted_by_employee_id, revision FROM hr.calendar_entry WHERE entry_id = %s
    """, (created["id"],)).fetchone() == (True, admin, 3)
    assert change(conn, login, action="delete", id=created["id"], revision=3) == GONE
    assert save_holiday(conn, login, "復原", "2027-02-03", created["id"], 3) == GONE
    assert change(conn, login, action="delete", id=999999999, revision=1) == GONE


def test_stale_revision_is_rejected(calendar_db):
    conn = calendar_db
    _, login = admin_login(conn)
    entry = holiday(save_holiday(conn, login, "除夕", "2027-02-05"), "2027-02-05")
    save_holiday(conn, login, "除夕（新）", "2027-02-05", entry["id"], 1)
    assert save_holiday(conn, login, "除夕（舊）", "2027-02-05", entry["id"], 1) == STALE
    assert change(conn, login, action="delete", id=entry["id"], revision=1) == STALE
    assert holiday(overview(conn, login), "2027-02-05")["title"] == "除夕（新）"


def test_holiday_date_must_be_free(calendar_db):
    conn = calendar_db
    _, login = admin_login(conn)
    first = holiday(save_holiday(conn, login, "除夕", "2027-02-05"), "2027-02-05")
    taken = {"status": 409, "field": "startDate", "error": "這天已有節日「除夕」。"}
    assert save_holiday(conn, login, "另一個", "2027-02-05") == taken
    other = holiday(save_holiday(conn, login, "春節初一", "2027-02-06"), "2027-02-06")
    assert save_holiday(conn, login, "春節初一", "2027-02-05", other["id"], 1) == taken
    change(conn, login, action="delete", id=first["id"], revision=1)
    assert holiday(save_holiday(conn, login, "除夕", "2027-02-05"), "2027-02-05")["revision"] == 1


def test_concurrent_holiday_keeps_one(isolated_db):
    conn = isolated_db
    date = conn.execute("""
        SELECT d::date FROM generate_series(DATE '2049-03-01', DATE '2049-03-31', interval '1 day') AS d
        WHERE NOT EXISTS (SELECT 1 FROM hr.calendar_entry AS c WHERE c.kind = 'holiday' AND c.start_date = d::date)
        LIMIT 1
    """).fetchone()[0].isoformat()
    admins = [admin_login(conn) for _ in range(2)]
    fixtures = [person for person, _ in admins]
    departments = [row[0] for row in conn.execute(
        "SELECT DISTINCT department_id FROM hr.employee WHERE employee_id = ANY(%s)", (fixtures,))]
    conn.commit()

    def run(login):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = save_holiday(worker, login, "同時新增", date, month="2049-03")
            worker.commit()
            return result

    barrier = Barrier(2, timeout=10)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, [login for _, login in admins]))
        assert sorted(result.get("status", 200) for result in results) == [200, 409]
        assert conn.execute("""
            SELECT count(*) FROM hr.calendar_entry WHERE kind = 'holiday' AND start_date = %s AND deleted_at IS NULL
        """, (date,)).fetchone()[0] == 1
    finally:
        conn.rollback()
        with conn.transaction():
            entries = "SELECT entry_id FROM hr.calendar_entry WHERE created_by_employee_id = ANY(%s)"
            conn.execute(f"DELETE FROM hr.calendar_entry_change WHERE entry_id IN ({entries})", (fixtures,))
            conn.execute("DELETE FROM hr.calendar_entry WHERE created_by_employee_id = ANY(%s)", (fixtures,))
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


def test_import_skips_taken_dates(calendar_db):
    conn = calendar_db
    _, login = admin_login(conn)
    save_holiday(conn, login, "自訂除夕", "2027-02-05")
    items = [{"date": "2027-02-04", "title": "小年夜"}, {"date": "2027-02-05", "title": "除夕"},
             {"date": "2027-02-06", "title": "春節初一"}]
    result = change(conn, login, action="importHolidays", year=2027, items=items)
    assert result["result"] == {"added": 2, "skipped": 1}
    assert [(item["date"], item["title"]) for item in result["holidays"]] == [
        ("2027-02-04", "小年夜"), ("2027-02-05", "自訂除夕"), ("2027-02-06", "春節初一")]
    assert change(conn, login, action="importHolidays", year=2027, items=items)["result"] == {"added": 0, "skipped": 3}

    for year, bad in (
        (2051, [{"date": "2051-01-01", "title": "開國紀念日"}]),
        (2027, [{"date": "2028-01-01", "title": "開國紀念日"}]),
        (2027, [{"date": "2027-01-01", "title": "開國紀念日"}, {"date": "2027-01-01", "title": "重複"}]),
        (2027, []),
        (2027, [{"date": "2027-01-01", "title": "節" * 21}]),
        (2027, [{"date": "2027-02-30", "title": "無效"}]),
        (2027, "2027"),
    ):
        assert change(conn, login, action="importHolidays", year=year, items=bad) == BAD_IMPORT, (year, bad)
    plain_login = sign_in(conn, employee(conn, department(conn, None)))
    assert change(conn, plain_login, action="importHolidays", year=2027, items=items) == FORBIDDEN


def test_identity_switch_does_not_grant_edit(calendar_db):
    conn = calendar_db
    _, login = admin_login(conn)
    plain = employee(conn, department(conn, None))
    plain_login = sign_in(conn, plain)
    token = token_hash()
    started = conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                           (login, token, Jsonb({"action": "start", "employeeId": plain}))).fetchone()[0]
    assert started["person"]["employeeId"] == plain
    # The calendar follows the actual sign-in: the administrator keeps editing, the person still cannot.
    assert overview(conn, login)["canEdit"] is True
    assert "status" not in save_holiday(conn, login, "切換中", "2027-02-10")
    assert save_holiday(conn, plain_login, "不可", "2027-02-11") == FORBIDDEN


def test_changes_are_recorded(calendar_db):
    conn = calendar_db
    admin, login = admin_login(conn)
    entry = holiday(save_holiday(conn, login, "端午節", "2027-06-09", month="2027-06"), "2027-06-09")
    save_holiday(conn, login, "端午", "2027-06-09", entry["id"], 1, month="2027-06")
    conn.execute("UPDATE hr.calendar_entry SET title = '直接修改' WHERE entry_id = %s", (entry["id"],))
    direct = holiday(overview(conn, login, "2027-06"), "2027-06-09")
    assert (direct["revision"], direct["updatedBy"]) == (3, None)
    change(conn, login, action="delete", id=entry["id"], revision=3, month="2027-06")

    history = conn.execute("""
        SELECT action, actor_employee_id, changes FROM hr.calendar_entry_change WHERE entry_id = %s ORDER BY change_id
    """, (entry["id"],)).fetchall()
    assert history == [
        ("created", admin, [{"field": "title", "after": "端午節"}, {"field": "startDate", "after": "2027-06-09"},
                            {"field": "endDate", "after": "2027-06-09"}]),
        ("updated", admin, [{"field": "title", "before": "端午節", "after": "端午"}]),
        ("updated", None, [{"field": "title", "before": "端午", "after": "直接修改"}]),
        ("deleted", admin, []),
    ]


def test_entry_checks_by_kind(calendar_db):
    conn = calendar_db
    _, login = admin_login(conn)
    columns = "kind, title, start_date, end_date, start_time, end_time, location, content"

    def insert(*values):
        return conn.execute(f"INSERT INTO hr.calendar_entry({columns}) VALUES (%s, %s, %s, %s, %s, %s, %s, %s) "
                            "RETURNING entry_id", values).fetchone()[0]

    rejected = [
        ("holiday", "跨日", "2027-02-04", "2027-02-05", None, None, None, None),
        ("holiday", "有內容", "2027-02-04", "2027-02-04", None, None, None, "說明"),
        ("holiday", "節" * 21, "2027-02-04", "2027-02-04", None, None, None, None),
        ("event", "只有開始", "2027-02-04", "2027-02-04", "08:00", None, None, None),
        ("event", "倒轉", "2027-02-04", "2027-02-04", "10:00", "09:00", None, None),
        ("event", "非十分鐘", "2027-02-04", "2027-02-04", "08:05", "09:00", None, None),
        ("event", "x" * 41, "2027-02-04", "2027-02-04", None, None, None, None),
        ("event", "過長", "2027-01-01", "2028-01-02", None, None, None, None),
        ("event", " 前後空白 ", "2027-02-04", "2027-02-04", None, None, None, None),
        ("announcement", "沒有內容", "2027-02-04", "2027-02-10", None, None, None, None),
        ("announcement", "有地點", "2027-02-04", "2027-02-10", None, None, "大禮堂", "內容"),
        ("other", "未知", "2027-02-04", "2027-02-04", None, None, None, None),
    ]
    for values in rejected:
        with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
            insert(*values)

    drill = insert("event", "消防演練", "2027-01-30", "2027-02-02", "14:00", "16:00", "大禮堂", None)
    insert("announcement", "三月公告", "2027-03-01", "2027-03-31", None, None, None, "內容")
    entries = overview(conn, login)["entries"]
    assert entries == [{"id": drill, "kind": "event", "title": "消防演練", "startDate": "2027-01-30",
                        "endDate": "2027-02-02", "startTime": "14:00", "endTime": "16:00", "location": "大禮堂",
                        "content": None, "revision": 1, "updatedAt": entries[0]["updatedAt"], "updatedBy": None}]
    assert [item["id"] for item in overview(conn, login, "2027-01")["entries"]] == [drill]
    assert [item["title"] for item in overview(conn, login, "2027-03")["entries"]] == ["三月公告"]
    with pytest.raises(psycopg.errors.RaiseException), conn.transaction():
        conn.execute("UPDATE hr.calendar_entry SET kind = 'announcement', content = '內容' WHERE entry_id = %s", (drill,))


def test_calendar_objects_are_private(calendar_db):
    conn = calendar_db
    assert conn.execute("""
        SELECT bool_and(c.relrowsecurity AND pg_get_userbyid(c.relowner) = 'hr'), count(*)
        FROM pg_class AS c WHERE c.oid IN ('hr.calendar_entry'::regclass, 'hr.calendar_entry_change'::regclass)
    """).fetchone() == (True, 2)
    assert conn.execute("""
        SELECT bool_and(NOT has_table_privilege(r.rolname, 'hr.calendar_entry', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_table_privilege(r.rolname, 'hr.calendar_entry_change', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_sequence_privilege(r.rolname, 'hr.calendar_entry_entry_id_seq', 'USAGE,SELECT,UPDATE')
          AND NOT has_sequence_privilege(r.rolname, 'hr.calendar_entry_change_change_id_seq', 'USAGE,SELECT,UPDATE'))
        FROM pg_roles AS r WHERE r.rolname = ANY(%s)
    """, (list(WEB_ROLES),)).fetchone() in ((True,), (None,))
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s) AND p.proname LIKE 'calendar\\_%%'
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    assert functions == [
        ("calendar_change", True, "hr", granted),
        ("calendar_entry_record_change", False, "hr", []),
        ("calendar_entry_stamp", False, "hr", []),
        ("calendar_json_date", False, "hr", []),
        ("calendar_json_text", False, "hr", []),
        ("calendar_month", False, "hr", []),
        ("calendar_overview", True, "hr", granted),
    ]
