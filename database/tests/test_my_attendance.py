"""Exercise the read-only attendance functions with synthetic rosters, devices and punches in wjcch_db_test."""

from datetime import date, datetime, timedelta
import re
from uuid import uuid4
from zoneinfo import ZoneInfo

from psycopg.types.json import Jsonb

from test_employee_maintenance import WEB_ROLES, department, employee, isolated_db, make_admin, sign_in, token_hash
from test_punch_roster_check import check

TAIPEI = ZoneInfo("Asia/Taipei")
PAST = date(2026, 10, 5)


def at(day, hour, minute=0, second=0):
    return datetime(day.year, day.month, day.day, tzinfo=TAIPEI) + timedelta(hours=hour, minutes=minute, seconds=second)


def minute_now():
    return datetime.now(TAIPEI).replace(second=0, microsecond=0)


def when(value):
    return datetime.fromisoformat(value) if value else None


class Ward:
    """A unit with its own effective rosters, two fresh synthetic devices and every other device out of use."""

    def __init__(self, conn):
        self.conn = conn
        self.tag = uuid4().hex[:6]
        self.unit = department(conn, None, "attendance")
        self.author = employee(conn, self.unit)
        self.versions = {}
        conn.execute("UPDATE hr.punch_device SET is_active = false")
        self.a, self.b = (self.device(label, datetime.now(TAIPEI)) for label in "AB")

    def device(self, label, seen):
        return self.conn.execute("""
            INSERT INTO hr.punch_device(serial_no, name, last_seen_at) VALUES (%s, %s, %s) RETURNING punch_device_id
        """, (f"ATT-{uuid4().hex[:10]}", f"出勤卡機{label} {self.tag}", seen)).fetchone()[0]

    def person(self, account=True, devices=None, **fields):
        person = employee(self.conn, self.unit, **fields)
        if account:
            number = f"8{uuid4().int % 10**9:09d}"
            for device in devices or (self.a, self.b):
                self.conn.execute("""
                    INSERT INTO hr.employee_device_mapping(employee_id, punch_device_id, device_user_no)
                    VALUES (%s, %s, %s)
                """, (person, device, number))
        return person

    def version(self, day):
        month = day.replace(day=1)
        if month not in self.versions:
            self.versions[month] = self.conn.execute("""
                INSERT INTO hr.roster_version(department_id, month_start, status, updated_by_employee_id, effective_at)
                VALUES (%s, %s, 'effective', %s, now()) RETURNING version_id
            """, (self.unit, month, self.author)).fetchone()[0]
        return self.versions[month]

    def shift(self, person, day, *segments):
        """An effective work day with explicit segments, each a (start, end) pair of datetimes."""
        roster_day = self.conn.execute("""
            INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'work')
            RETURNING roster_day_id
        """, (self.version(day), person, day)).fetchone()[0]
        for number, (start, end) in enumerate(segments, 1):
            self.conn.execute("""
                INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at) VALUES (%s, %s, %s, %s)
            """, (roster_day, number, start, end))

    def day_shift(self, person, day):
        self.shift(person, day, (at(day, 8), at(day, 12)), (at(day, 13), at(day, 17)))

    def late_shift(self, person, day):
        """Another shift on the same day, eight hours as well, for a 調班 on one date."""
        self.shift(person, day, (at(day, 13), at(day, 21)))

    def preset(self, person, day, code):
        """An effective day with one of the hospital-wide shift types, as the roster editor saves it."""
        kind, type_id, version_id = self.conn.execute("""
            SELECT kind, shift_type_id, active_version_id FROM hr.roster_shift_type
            WHERE department_id IS NULL AND code = %s
        """, (code,)).fetchone()
        self.conn.execute("""
            INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind, shift_code, shift_type_id,
              shift_type_version_id) VALUES (%s, %s, %s, %s, %s, %s, %s)
        """, (self.version(day), person, day, kind, code, type_id, version_id))

    def punch(self, person, moment, device=None):
        self.conn.execute("""
            INSERT INTO hr.raw_punch(punch_device_id, device_user_no, punched_at, verify_type, punch_state)
            SELECT m.punch_device_id, m.device_user_no, %s, 1, 0 FROM hr.employee_device_mapping AS m
            WHERE m.employee_id = %s AND m.punch_device_id = %s
        """, (moment, person, device or self.a))


def attendance(conn, person, first, last):
    return check(conn, "hr.attendance_shifts(%s, %s, %s)", person, first, last)


def by_date(result):
    return {date.fromisoformat(day["date"]): day for day in result["days"]}


def ends(day):
    shift = day["shift"]
    return tuple((point["state"], when(point.get("at")), point.get("minutes")) for point in (shift["in"], shift["out"]))


def roles(day):
    return [(punch["role"], when(punch["at"])) for punch in day["punches"]]


def test_pairs_punches_with_the_shift(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    days = [PAST + timedelta(days=offset) for offset in range(12)]
    for day in days[:10]:
        ward.day_shift(person, day)
    plan = {
        0: [(7, 50), (17, 5)],
        1: [(8, 0, 59), (16, 59, 30)],
        2: [(8, 12), (16, 30)],
        3: [(7, 55)],
        4: [(17, 20)],
        5: [(12, 30)],
        7: [(7, 40), (7, 41, 0, "b"), (17, 1)],
        8: [(7, 50), (7, 51)],
        9: [(5, 30), (8, 1), (17, 0)],
        10: [(9, 0)],
        11: [(9, 0)],
    }
    for index, times in plan.items():
        for time in times:
            hour, minute, *rest = time
            second = rest[0] if rest else 0
            device = ward.b if rest[1:] == ["b"] else ward.a
            ward.punch(person, at(days[index], hour, minute, second), device)
    ward.preset(person, days[10], "R")

    result = attendance(conn, person, days[0], days[-1])
    assert set(result) == {"hasAccount", "exempt", "syncedAt", "days"}
    assert result["hasAccount"] is True and result["exempt"] is False
    found = by_date(result)
    assert list(found) == days
    d = days
    assert ends(found[d[0]]) == (("ok", at(d[0], 7, 50), None), ("ok", at(d[0], 17, 5), None))
    # Seconds are dropped: 08:00:59 is on time, 16:59:30 is a minute early.
    assert ends(found[d[1]]) == (("ok", at(d[1], 8, 0, 59), None), ("early", at(d[1], 16, 59, 30), 1))
    assert ends(found[d[2]]) == (("late", at(d[2], 8, 12), 12), ("early", at(d[2], 16, 30), 30))
    assert ends(found[d[3]]) == (("ok", at(d[3], 7, 55), None), ("missing", None, None))
    assert ends(found[d[4]]) == (("missing", None, None), ("ok", at(d[4], 17, 20), None))
    # A single punch from the middle of the shift on (12:30) is the clock-out.
    assert ends(found[d[5]]) == (("missing", None, None), ("early", at(d[5], 12, 30), 270))
    assert roles(found[d[5]]) == [("out", at(d[5], 12, 30))]
    assert ends(found[d[6]]) == (("missing", None, None), ("missing", None, None))
    assert found[d[6]]["punches"] == []
    # Both devices count alike; a repeated punch is listed but used only once.
    assert roles(found[d[7]]) == [("in", at(d[7], 7, 40)), ("extra", at(d[7], 7, 41)), ("out", at(d[7], 17, 1))]
    assert ends(found[d[8]]) == (("ok", at(d[8], 7, 50), None), ("missing", None, None))
    assert roles(found[d[8]]) == [("in", at(d[8], 7, 50)), ("extra", at(d[8], 7, 51))]
    # 05:30 is before the shift's window opens at 06:00.
    assert ends(found[d[9]]) == (("late", at(d[9], 8, 1), 1), ("ok", at(d[9], 17), None))
    assert roles(found[d[9]]) == [("extra", at(d[9], 5, 30)), ("in", at(d[9], 8, 1)), ("out", at(d[9], 17))]

    shift = found[d[0]]["shift"]
    assert shift["kind"] == "work" and shift["phase"] == "closed" and "code" not in shift
    assert [(when(s["start"]), when(s["end"])) for s in shift["segments"]] == [
        (at(d[0], 8), at(d[0], 12)), (at(d[0], 13), at(d[0], 17))]
    assert (when(shift["start"]), when(shift["end"])) == (at(d[0], 8), at(d[0], 17))
    rest_day = found[d[10]]
    assert rest_day["shift"] == {"kind": "off", "code": "R", "name": "一般休假"}
    assert roles(rest_day) == [("extra", at(d[10], 9))]
    assert "shift" not in found[d[11]] and roles(found[d[11]]) == [("extra", at(d[11], 9))]


def test_preset_and_overnight_shifts_keep_their_own_punches(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    night, morning, preset = PAST, PAST + timedelta(days=1), PAST + timedelta(days=3)
    ward.shift(person, night, (at(night, 23), at(morning, 7)))
    ward.shift(person, morning, (at(morning, 9), at(morning, 17)))
    # Only two hours apart, so 08:00 divides the punches between the night and the morning shift.
    for moment in (at(night, 22, 55), at(morning, 7, 30), at(morning, 8, 20), at(morning, 17)):
        ward.punch(person, moment)
    ward.preset(person, preset, "A")
    ward.punch(person, at(preset, 7, 58))
    ward.punch(person, at(preset, 12, 1))
    ward.punch(person, at(preset, 17, 3))

    found = by_date(attendance(conn, person, night, preset))
    assert list(found) == [night, morning, preset]
    assert ends(found[night]) == (("ok", at(night, 22, 55), None), ("ok", at(morning, 7, 30), None))
    assert ends(found[morning]) == (("ok", at(morning, 8, 20), None), ("ok", at(morning, 17), None))
    shift = found[preset]["shift"]
    assert (shift["code"], shift["name"]) == ("A", "A 班")
    assert len(shift["segments"]) == 2 and when(shift["end"]) == at(preset, 17)
    # The break needs no punches; a punch at noon is only an extra one.
    assert roles(found[preset]) == [("in", at(preset, 7, 58)), ("extra", at(preset, 12, 1)), ("out", at(preset, 17, 3))]

    # A neighbouring shift outside the range still keeps its punches.
    found = by_date(attendance(conn, person, morning, morning))
    assert list(found) == [morning]
    assert roles(found[morning]) == [("in", at(morning, 8, 20)), ("out", at(morning, 17))]


def test_open_shifts_and_pending_syncs(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    now = minute_now()
    stale = ward.device("C", now - timedelta(hours=4, minutes=45))
    first, last = (now - timedelta(days=2)).date(), (now + timedelta(days=1)).date()

    working = ward.person()
    start = now - timedelta(hours=1)
    ward.shift(working, start.date(), (start, now + timedelta(hours=3)))
    ward.punch(working, start + timedelta(minutes=10))
    ward.punch(working, start + timedelta(minutes=40))
    day = by_date(attendance(conn, working, first, last))[start.date()]
    # A late clock-in shows at once; a punch before the end is not taken as the clock-out while the shift is open.
    assert day["shift"]["phase"] == "open"
    assert ends(day) == (("late", start + timedelta(minutes=10), 10), ("pending", None, None))
    assert [role for role, _ in roles(day)] == ["in", "extra"]

    coming = ward.person()
    start = now + timedelta(hours=5)
    ward.shift(coming, start.date(), (start, start + timedelta(hours=8)))
    day = by_date(attendance(conn, coming, first, last))[start.date()]
    assert day["shift"]["phase"] == "upcoming" and ends(day) == (("pending", None, None), ("pending", None, None))

    # The shift ended five hours ago and was judged half an hour later, but device C last reported before that.
    waiting = ward.person(devices=(ward.a, stale))
    start = now - timedelta(hours=12)
    ward.shift(waiting, start.date(), (start, now - timedelta(hours=5)))
    ward.punch(waiting, start - timedelta(minutes=5))
    result = attendance(conn, waiting, first, last)
    day = by_date(result)[start.date()]
    assert when(result["syncedAt"]) == now - timedelta(hours=4, minutes=45)
    assert day["shift"]["phase"] == "syncing"
    assert ends(day) == (("ok", start - timedelta(minutes=5), None), ("syncing", None, None))

    settled = ward.person(devices=(ward.a,))
    ward.shift(settled, start.date(), (start, now - timedelta(hours=5)))
    day = by_date(attendance(conn, settled, first, last))[start.date()]
    assert day["shift"]["phase"] == "closed" and ends(day) == (("missing", None, None), ("missing", None, None))

    # Missing punches are judged from 30 minutes after the end; a clock-out within four hours of the end still counts.
    ending = ward.person(devices=(ward.a,))
    start = now - timedelta(hours=8, minutes=20)
    ward.shift(ending, start.date(), (start, now - timedelta(minutes=20)))
    ward.punch(ending, start)
    day = by_date(attendance(conn, ending, first, last))[start.date()]
    assert day["shift"]["phase"] == "open" and ends(day) == (("ok", start, None), ("pending", None, None))

    ended = ward.person(devices=(ward.a,))
    start = now - timedelta(hours=8, minutes=40)
    ward.shift(ended, start.date(), (start, now - timedelta(minutes=40)))
    ward.punch(ended, start)
    day = by_date(attendance(conn, ended, first, last))[start.date()]
    assert day["shift"]["phase"] == "closed" and ends(day) == (("ok", start, None), ("missing", None, None))

    late_out = ward.person(devices=(ward.a,))
    start = now - timedelta(hours=11, minutes=30)
    ward.shift(late_out, start.date(), (start, now - timedelta(hours=3, minutes=30)))
    ward.punch(late_out, now - timedelta(minutes=30))
    day = by_date(attendance(conn, late_out, first, last))[start.date()]
    assert day["shift"]["phase"] == "closed"
    assert ends(day) == (("missing", None, None), ("ok", now - timedelta(minutes=30), None))

    unlinked = ward.person(account=False)
    ward.shift(unlinked, start.date(), (start, now - timedelta(hours=5)))
    result = attendance(conn, unlinked, first, last)
    assert result["hasAccount"] is False and result["syncedAt"] is None
    assert ends(by_date(result)[start.date()]) == (("no_account", None, None), ("no_account", None, None))


def test_single_punches_and_the_four_hour_window(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    days = [PAST + timedelta(days=offset) for offset in range(3)]
    for day in days:
        ward.day_shift(person, day)
    # Before the middle of the shift (12:30) a single punch is the clock-in.
    ward.punch(person, at(days[0], 12, 29, 59))
    # The window closes four hours after the end: 20:59 is the clock-out, 21:00 is not claimed.
    ward.punch(person, at(days[1], 7, 50))
    ward.punch(person, at(days[1], 20, 59))
    ward.punch(person, at(days[2], 7, 50))
    ward.punch(person, at(days[2], 21))

    found = by_date(attendance(conn, person, days[0], days[-1]))
    assert ends(found[days[0]]) == (("late", at(days[0], 12, 29, 59), 269), ("missing", None, None))
    assert roles(found[days[0]]) == [("in", at(days[0], 12, 29, 59))]
    assert ends(found[days[1]]) == (("ok", at(days[1], 7, 50), None), ("ok", at(days[1], 20, 59), None))
    assert ends(found[days[2]]) == (("ok", at(days[2], 7, 50), None), ("missing", None, None))
    assert roles(found[days[2]]) == [("in", at(days[2], 7, 50)), ("extra", at(days[2], 21))]


def test_overlapping_windows_go_to_the_nearer_shift(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    evening, early = PAST, PAST + timedelta(days=1)
    # Five hours apart: alone they would claim until 02:00 and from 01:00; that overlap is nearer the early shift.
    ward.shift(person, evening, (at(evening, 14), at(evening, 22)))
    ward.shift(person, early, (at(early, 3), at(early, 11)))
    for moment in (at(evening, 13, 55), at(early, 0, 45), at(early, 1, 30), at(early, 11)):
        ward.punch(person, moment)

    found = by_date(attendance(conn, person, evening, early))
    # 00:45 is nearer the early shift but outside its own window, so it stays with the evening shift.
    assert ends(found[evening]) == (("ok", at(evening, 13, 55), None), ("ok", at(early, 0, 45), None))
    assert ends(found[early]) == (("ok", at(early, 1, 30), None), ("ok", at(early, 11), None))


def test_exempt_staff_and_employment_dates(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    exempt = ward.person(attendance_required=False, attendance_exception_reason="合成免打卡")
    ward.day_shift(exempt, PAST)
    ward.punch(exempt, at(PAST, 8, 30))
    result = attendance(conn, exempt, PAST, PAST)
    assert result["exempt"] is True
    day = by_date(result)[PAST]
    assert set(day["shift"]) == {"kind", "segments", "start", "end"}
    assert roles(day) == [("extra", at(PAST, 8, 30))]

    hired, resigned = PAST + timedelta(days=1), PAST + timedelta(days=2)
    person = ward.person(hire_date=hired, resign_date=resigned, employment_status="resigned")
    for offset in range(4):
        day = PAST + timedelta(days=offset)
        ward.day_shift(person, day)
        ward.punch(person, at(day, 7, 50))
    found = by_date(attendance(conn, person, PAST, PAST + timedelta(days=3)))
    assert list(found) == [hired, resigned]


def test_my_attendance_follows_the_sign_in(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    today = datetime.now(TAIPEI).date()
    month = today.replace(day=1)
    person = ward.person(hire_date=date(2026, 9, 15))
    other = ward.person()
    ward.punch(person, at(date(2026, 8, 20), 8))
    ward.punch(person, at(today, 0, 1))
    ward.punch(other, at(today, 0, 2))
    login = sign_in(conn, person)

    def mine(token, month_start):
        return check(conn, "hr.my_attendance(%s, %s)", token, month_start)

    assert mine(token_hash(), month) == {"status": 401, "error": "請重新登入。"}
    invalid = {"status": 400, "error": "查詢的月份有誤。"}
    next_month = (month + timedelta(days=32)).replace(day=1)
    assert mine(login, month + timedelta(days=1)) == invalid
    # Without an effective roster beyond this month, the next month cannot be opened.
    assert mine(login, next_month) == invalid
    result = mine(login, month)
    assert set(result) == {"month", "today", "firstMonth", "lastMonth", "hasAccount", "exempt", "syncedAt", "longLeaves",
                           "days", "overtime"}
    assert (result["month"], result["today"]) == (month.strftime("%Y-%m"), today.isoformat())
    assert result["lastMonth"] == month.strftime("%Y-%m")
    # The punch before the hire date does not open an earlier month.
    assert result["firstMonth"] == "2026-09"
    assert [roles(day) for day in result["days"]] == [[("extra", at(today, 0, 1))]]
    september = mine(login, date(2026, 9, 1))
    assert september["days"] == []

    # An effective roster next month opens it, with its shifts listed ahead of time and nothing judged.
    ahead = next_month + timedelta(days=9)
    ward.day_shift(person, ahead)
    upcoming = mine(login, next_month)
    assert (upcoming["month"], upcoming["lastMonth"]) == (next_month.strftime("%Y-%m"),) * 2
    assert [day["date"] for day in upcoming["days"]] == [ahead.isoformat()]
    shift = upcoming["days"][0]["shift"]
    assert (shift["phase"], shift["in"], shift["out"]) == ("upcoming", {"state": "pending"}, {"state": "pending"})
    assert upcoming["days"][0]["punches"] == []
    assert mine(login, month)["lastMonth"] == next_month.strftime("%Y-%m")
    assert mine(login, (next_month + timedelta(days=32)).replace(day=1)) == invalid

    functions = conn.execute("""
        SELECT p.proname, p.provolatile, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN pg_roles AS r
        WHERE n.nspname = 'hr' AND r.rolname = ANY(%s)
          AND p.proname IN ('attendance_month', 'attendance_shifts', 'my_attendance', 'punched_breaks',
            'shift_breaks')
        GROUP BY p.proname, p.provolatile, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert functions == [
        ("attendance_month", "s", False, "hr", []),
        ("attendance_shifts", "s", False, "hr", []),
        ("my_attendance", "s", True, "hr", ["hr_web_pilot"] if pilot else []),
        ("punched_breaks", "s", False, "hr", []),
        ("shift_breaks", "i", False, "hr", []),
    ]


def test_my_attendance_follows_the_identity_switch(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    today = datetime.now(TAIPEI).date()
    month = today.replace(day=1).strftime("%Y-%m")
    person = ward.person(hire_date=date(2026, 9, 15))
    ward.punch(person, at(today, 0, 1))
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)
    ordinary_login = sign_in(conn, ward.person())

    def switch(login, token, action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    def switched(login, token, **fields):
        return check(conn, "hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                     login, token, Jsonb({"action": "attendance", **fields}))

    token = token_hash()
    assert switch(admin_login, token, "start", employeeId=person)["person"]["employeeId"] == person

    # Acting as the person shows exactly what the person sees after signing in; the administrator's own month stays theirs.
    seen = switched(admin_login, token, month=month)
    assert seen == check(conn, "hr.my_attendance(%s, %s)", sign_in(conn, person), month + "-01")
    assert (seen["month"], seen["firstMonth"], seen["hasAccount"]) == (month, month, True)
    assert [roles(day) for day in seen["days"]] == [[("extra", at(today, 0, 1))]]
    assert check(conn, "hr.my_attendance(%s, %s)", admin_login, month + "-01")["hasAccount"] is False

    assert switched(admin_login, token, month="2026-13") == {"status": 422, "error": "請檢查打卡紀錄月份。"}
    assert switched(admin_login, token) == {"status": 422, "error": "請檢查打卡紀錄月份。"}
    next_month = (today.replace(day=1) + timedelta(days=32)).strftime("%Y-%m")
    assert switched(admin_login, token, month=next_month) == {"status": 400, "error": "查詢的月份有誤。"}

    assert switched(ordinary_login, token, month=month)["status"] == 403
    assert switched(admin_login, token_hash(), month=month)["status"] == 409
    assert switch(admin_login, None, "stop")["ended"]
    assert switched(admin_login, token, month=month)["status"] == 409
    assert conn.execute("SELECT count(*) FROM hr.admin_identity_switch_action").fetchone() == (0,)


def judge_breaks_from(conn, day):
    """Breaks are judged from 2026-12-22 on; let the test's own transaction start earlier, to have shifts long over."""
    source = conn.execute("SELECT pg_get_functiondef('hr.shift_breaks(tstzmultirange, date)'::regprocedure)").fetchone()[0]
    changed, count = re.subn(r"DATE '\d{4}-\d{2}-\d{2}'", f"DATE '{day.isoformat()}'", source)
    assert count == 1
    conn.execute(changed)


def breaks(day):
    """Each break as (number, start, end, the clock-out before it, the clock-in after it)."""
    def end(point):
        return (point["state"], when(point.get("at")), point.get("minutes")) if point else None
    return [(item["no"], when(item["start"]), when(item["end"]), end(item.get("out")), end(item.get("in")))
            for item in day["shift"].get("breaks", [])]


def test_breaks_of_three_hours_have_their_own_punches(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST)
    ward = Ward(conn)
    person = ward.person()
    d = [PAST + timedelta(days=offset) for offset in range(10)]

    def split(day, *hours):
        ward.shift(person, day, *((at(day, start), at(day, end)) for start, end in hours))

    def punches(day, *times):
        for hour, minute in times:
            ward.punch(person, at(day, hour, minute))

    for day in d[:7]:
        split(day, (8, 12), (15, 19))
    punches(d[0], (7, 55), (12, 2), (14, 58), (19, 1))
    punches(d[1], (7, 55), (11, 40), (15, 9), (19, 1))
    punches(d[2], (7, 55), (19, 1))
    # One punch in the break counts for the nearer part only: 13:29 for the morning, 13:31 for the afternoon.
    punches(d[3], (7, 55), (13, 29), (19, 1))
    punches(d[4], (7, 55), (13, 31), (19, 1))
    # The afternoon was never worked.
    punches(d[5], (7, 55), (12, 0))
    # A second punch near noon is an extra one.
    punches(d[6], (7, 55), (12, 1), (12, 3), (15, 0), (19, 0))
    # Ten minutes short of three hours: one part, whose break needs no punches.
    ward.shift(person, d[7], (at(d[7], 8), at(d[7], 12)), (at(d[7], 14, 50), at(d[7], 19)))
    punches(d[7], (7, 55), (19, 1))
    # Three parts, the first two an hour apart: one break. Past midnight: a break into the next day.
    split(d[8], (6, 8), (9, 11), (16, 18))
    punches(d[8], (5, 58), (11, 4), (16, 2), (18, 0))
    split(d[9], (20, 23), (27, 31))
    punches(d[9], (19, 58), (23, 1), (26, 55), (31, 2))

    found = by_date(attendance(conn, person, d[0], d[-1]))
    noon, three = [at(day, 12) for day in d], [at(day, 15) for day in d]
    ok = [(("ok", at(day, 7, 55), None), ("ok", at(day, 19, 1), None)) for day in d]
    assert ends(found[d[0]]) == ok[0]
    assert breaks(found[d[0]]) == [
        (1, noon[0], three[0], ("ok", at(d[0], 12, 2), None), ("ok", at(d[0], 14, 58), None))]
    assert found[d[0]]["shift"]["breaks"][0]["phase"] == "closed"
    assert [role for role, _ in roles(found[d[0]])] == ["in", "out", "in", "out"]
    assert ends(found[d[1]]) == ok[1]
    assert breaks(found[d[1]])[0][3:] == (("early", at(d[1], 11, 40), 20), ("late", at(d[1], 15, 9), 9))
    missing = ("missing", None, None)
    assert ends(found[d[2]]) == ok[2] and breaks(found[d[2]])[0][3:] == (missing, missing)
    assert breaks(found[d[3]])[0][3:] == (("ok", at(d[3], 13, 29), None), missing)
    assert breaks(found[d[4]])[0][3:] == (missing, ("ok", at(d[4], 13, 31), None))
    assert ends(found[d[5]]) == (("ok", at(d[5], 7, 55), None), missing)
    assert breaks(found[d[5]])[0][3:] == (("ok", at(d[5], 12), None), missing)
    assert [role for role, _ in roles(found[d[6]])] == ["in", "extra", "out", "in", "out"]
    assert ends(found[d[7]]) == ok[7] and "breaks" not in found[d[7]]["shift"]
    assert breaks(found[d[8]]) == [
        (1, at(d[8], 11), at(d[8], 16), ("ok", at(d[8], 11, 4), None), ("late", at(d[8], 16, 2), 2))]
    assert breaks(found[d[9]]) == [
        (1, at(d[9], 23), at(d[9], 27), ("ok", at(d[9], 23, 1), None), ("ok", at(d[9], 26, 55), None))]
    assert len(found[d[9]]["punches"]) == 4

    # The day before the first one judged keeps to its two ends.
    judge_breaks_from(conn, d[3])
    found = by_date(attendance(conn, person, d[2], d[3]))
    assert "breaks" not in found[d[2]]["shift"] and len(breaks(found[d[3]])) == 1


def test_every_break_of_a_shift_is_judged_once_its_part_is_over(isolated_db):
    conn = isolated_db
    now = minute_now()
    judge_breaks_from(conn, (now - timedelta(days=3)).date())
    ward = Ward(conn)
    first, last = (now - timedelta(days=2)).date(), (now + timedelta(days=1)).date()
    person = ward.person()
    start = now - timedelta(hours=9)

    def h(hours, minutes=0):
        return start + timedelta(hours=hours, minutes=minutes)

    # 0–2, 5–8 and 11–13 hours from the start: nine hours in, the second part is over and the third has not begun.
    ward.shift(person, start.date(), (h(0), h(2)), (h(5), h(8)), (h(11), h(13)))
    ward.punch(person, h(0))
    ward.punch(person, h(5, 6))
    day = by_date(attendance(conn, person, first, last))[start.date()]
    pending, missing = ("pending", None, None), ("missing", None, None)
    assert day["shift"]["phase"] == "open" and ends(day) == (("ok", h(0), None), pending)
    assert breaks(day) == [
        (1, h(2), h(5), missing, ("late", h(5, 6), 6)), (2, h(8), h(11), missing, pending)]
    assert [item["phase"] for item in day["shift"]["breaks"]] == ["closed", "closed"]

    # A single early punch in a part still being worked is not its clock-out yet.
    working = ward.person()
    start = now - timedelta(hours=3)
    ward.shift(working, start.date(), (h(0), h(4)), (h(7), h(9)))
    ward.punch(working, h(0))
    ward.punch(working, h(2, 30))
    day = by_date(attendance(conn, working, first, last))[start.date()]
    assert breaks(day) == [(1, h(4), h(7), pending, pending)]
    assert (day["shift"]["breaks"][0]["phase"], [role for role, _ in roles(day)]) == ("open", ["in", "extra"])

    # Someone who need not punch, or has no account, is not judged around breaks either.
    exempt = ward.person(attendance_required=False, attendance_exception_reason="合成免打卡")
    unlinked = ward.person(account=False)
    for someone in (exempt, unlinked):
        ward.shift(someone, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 15), at(PAST, 19)))
    judge_breaks_from(conn, PAST)
    assert "breaks" not in by_date(attendance(conn, exempt, PAST, PAST))[PAST]["shift"]
    no_account = ("no_account", None, None)
    assert breaks(by_date(attendance(conn, unlinked, PAST, PAST))[PAST])[0][3:] == (no_account, no_account)


def test_leave_takes_the_punches_of_the_part_it_covers(isolated_db):
    from test_leave_requests import leave_row

    conn = isolated_db
    judge_breaks_from(conn, PAST)
    ward = Ward(conn)
    person = ward.person()
    d = [PAST + timedelta(days=offset) for offset in range(6)]
    for day in d[:5]:
        ward.shift(person, day, (at(day, 8), at(day, 12)), (at(day, 15), at(day, 19)))
    ward.shift(person, d[5], (at(d[5], 6), at(d[5], 8)), (at(d[5], 11), at(d[5], 13)), (at(d[5], 17), at(d[5], 19)))

    def leave(day, start, end, status="approved"):
        leave_row(conn, person, "personal", (end - start) * 60, status, starts=at(day, start), ends=at(day, end),
                  closed_at=datetime.now(TAIPEI) if status == "approved" else None)

    leave(d[0], 15, 19)
    leave(d[1], 8, 12)
    leave(d[2], 10, 12)
    leave(d[3], 8, 19)
    leave(d[4], 15, 19, "submitted")
    leave(d[5], 11, 13)
    for day, times in {0: [(7, 55), (12, 1)], 1: [(14, 55), (19, 1)], 2: [(7, 55), (10, 1), (15, 0), (19, 0)],
                       5: [(5, 55), (8, 1), (17, 0), (19, 0)]}.items():
        for hour, minute in times:
            ward.punch(person, at(d[day], hour, minute))

    found = by_date(attendance(conn, person, d[0], d[-1]))
    # What is left of the shift is one part, so its ends are the clock-in and the clock-out.
    assert ends(found[d[0]]) == (("ok", at(d[0], 7, 55), None), ("ok", at(d[0], 12, 1), None))
    assert ends(found[d[1]]) == (("ok", at(d[1], 14, 55), None), ("ok", at(d[1], 19, 1), None))
    assert "breaks" not in found[d[0]]["shift"] and "breaks" not in found[d[1]]["shift"]
    # Leave from 10:00 makes 10:00 the time to leave.
    assert breaks(found[d[2]])[0][3:] == (("ok", at(d[2], 10, 1), None), ("ok", at(d[2], 15), None))
    assert "in" not in found[d[3]]["shift"] and "breaks" not in found[d[3]]["shift"]
    # Leave still being approved takes nothing.
    assert len(breaks(found[d[4]])) == 1
    # The middle part taken: its two punches go, those of the parts beside it stay.
    assert breaks(found[d[5]]) == [(1, at(d[5], 8), at(d[5], 11), ("ok", at(d[5], 8, 1), None), None),
                                   (2, at(d[5], 13), at(d[5], 17), None, ("ok", at(d[5], 17), None))]
