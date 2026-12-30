"""Fills wjcch_db_help, the copy behind the help pictures, with two made-up units; see README.md."""
from datetime import date, datetime, timedelta
import hashlib
from pathlib import Path
import sys
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import psycopg

sys.path.insert(0, "/workspace/database/tests")
from test_comp_leave import opening
from test_employee_maintenance import assign, department
from test_home_attention import roster_request
from test_punch_corrections import Org
from test_roster_annual_leave import opened, send as send_own
from test_unit_roster_sheet import approve, cell, off, sent
from test_unit_shift_types import add_shift

TODAY = datetime.now(ZoneInfo("Asia/Taipei")).date()
THIS = TODAY.replace(day=1)
NEXT = (THIS + timedelta(days=32)).replace(day=1)
BEFORE = (THIS - timedelta(days=1)).replace(day=1)

NURSING = {"D": [(480, 960)], "E": [(960, 1440)], "N": [(0, 480)]}
OFFICE = {"A": [(480, 720), (780, 1020)], "A1": [(510, 750), (810, 1050)]}
# Name, one week's pattern and where in it the person starts. The first of each unit manages it.
NURSES = [("王小美", "DDDDDRR", 0), ("李小華", "DDDDRRD", 2), ("張心怡", "EEEERRD", 4), ("林小晴", "EEEEERR", 1),
          ("吳家明", "DDEEERR", 3), ("周小玲", "NNNNNRR", 0), ("許文文", "NNNNRRN", 3), ("鄭小安", "EEERNNR", 5),
          ("劉小雨", "DDDDDRR", 4), ("蔡小晴", "EEEERNR", 6)]
CLERKS = ["黃大同", "陳大文", "趙小雲", "孫大中", "楊小樂"]
# Days off the nurses have asked for next month; 李小華 has yet to ask, as the pictures show.
WISHES = {"王小美": {18: "RQ", 19: "RQ", 26: "AL"}, "張心怡": {12: "RQ", 20: "RQ", 21: "RQ"}, "林小晴": {25: "AL", 26: "AL"},
          "周小玲": {5: "RQ", 22: "RQ"}, "許文文": {27: "RQ", 28: "RQ"}, "鄭小安": {18: "CL"}, "蔡小晴": {20: "RQ", 29: "AL"}}


def connection():
    """The copy only, never the test database that other programs use."""
    password = Path("/workspace/.local/database/secrets/hr_local_password").read_text().strip()
    return psycopg.connect(host="wjcch", dbname="wjcch_db_help", user="hr", password=password, connect_timeout=20,
                           prepare_threshold=None, options="-c timezone=Asia/Taipei")


def days(month):
    day = month
    while day.month == month.month:
        yield day
        day += timedelta(days=1)


def plan(conn, unit, person, month, picks, times):
    """Saves the person's own draft: `picks` is the code of each day."""
    kinds = {}
    for day, code in picks.items():
        kinds.setdefault(code, []).append(day)
    for code, dates in kinds.items():
        revision = conn.execute("SELECT coalesce(max(revision), 0) FROM hr.roster_version WHERE department_id = %s "
                                "AND month_start = %s AND status = 'draft'", (unit, month)).fetchone()[0]
        work = times.get(code)
        result = conn.execute("SELECT hr.roster_draft_save(%s,%s,%s,%s,%s,%s::date[],%s,%s::integer[],%s::integer[],%s,NULL,false)",
                              (person, unit, person, month, revision, dates, "work" if work else "off",
                               [a for a, _ in work or []], [b for _, b in work or []], code)).fetchone()[0]
        assert "error" not in result, (person, code, result)


def sign_in(conn, person, key):
    token = f"help{key}".ljust(43, "x")
    binding = conn.execute("INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id) "
                           "VALUES (%s, 'local-synthetic-line', %s) RETURNING binding_id",
                           (person, "U" + hashlib.md5(token.encode()).hexdigest())).fetchone()[0]
    conn.execute("INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id) "
                 "VALUES (%s, clock_timestamp() - interval '1 minute', clock_timestamp() + interval '4 hours', %s)",
                 (hashlib.sha256(token.encode()).digest(), binding))


def rename(conn, person, name, number, unit=None):
    conn.execute("UPDATE hr.employee SET name = %s, employee_no = %s, hire_date = %s WHERE employee_id = %s",
                 (name, f"DEMO{number:02d}", date(2019, 3, 4) + timedelta(days=59 * number), person))
    if unit:
        conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (unit, person))


with connection() as conn:
    org = Org(conn)
    for unit, name in ((1, "院級"), (org.top, "護理部"), (org.unit, "示範病房")):
        conn.execute("UPDATE hr.department SET name = %s WHERE department_id = %s", (name, unit))
    rename(conn, org.executive, "何大山", 1)
    rename(conn, org.chief, "蘇小青", 2)
    # The ward's helper needs an author for its versions; no one in the unit is called that.
    conn.execute("UPDATE hr.employee SET department_id = 211 WHERE employee_id = %s", (org.ward.author,))

    nurses = [org.head, org.staff, org.other] + [org.ward.person() for _ in NURSES[3:]]
    for number, (person, (name, *_)) in enumerate(zip(nurses, NURSES)):
        rename(conn, person, name, 11 + number)

    top = department(conn, 1)
    unit = department(conn, top)
    conn.execute("UPDATE hr.department SET name = '行政部' WHERE department_id = %s", (top,))
    conn.execute("UPDATE hr.department SET name = '示範行政組' WHERE department_id = %s", (unit,))
    chief = org.ward.person(department_id=top)
    rename(conn, chief, "高小米", 3)
    clerks = [org.ward.person(department_id=unit) for _ in CLERKS]
    for number, (person, name) in enumerate(zip(clerks, CLERKS)):
        rename(conn, person, name, 31 + number)
    assign(conn, top, chief)
    assign(conn, unit, clerks[0])
    office = SimpleNamespace(unit=unit, head=clerks[0], chief=chief, executive=org.executive)

    for code, times in NURSING.items():
        add_shift(conn, org.unit, code, [times[0][0]], [times[0][1]], {"D": "白班", "E": "小夜班", "N": "大夜班"}[code],
                  {"D": 10, "E": 20, "N": 30}[code])
    for sort, (code, times) in enumerate(OFFICE.items(), 1):
        add_shift(conn, unit, code, [a for a, _ in times], [b for _, b in times], f"{code} 班", 10 * sort)

    for number, person in enumerate(nurses + clerks):
        opened(conn, person, 5 + number % 6)
        opening(conn, person, 60 * (8 + 5 * number % 27))

    conn.execute("INSERT INTO hr.calendar_entry(kind, title, start_date, end_date) SELECT 'holiday', '行憲紀念日', d, d FROM (VALUES (%s::date)) AS v(d) "
                 "WHERE NOT EXISTS (SELECT 1 FROM hr.calendar_entry WHERE kind = 'holiday' AND start_date = d AND deleted_at IS NULL)",
                 (date(THIS.year, 12, 25),))
    holidays = {row[0] + timedelta(days=n) for row in conn.execute(
        "SELECT start_date, end_date FROM hr.calendar_entry WHERE kind = 'holiday' AND deleted_at IS NULL").fetchall()
        for n in range((row[1] - row[0]).days + 1)}
    for month in (BEFORE, THIS):
        changes = []
        for person, (_, pattern, shift) in zip(nurses, NURSES):
            for day in days(month):
                code = pattern[(day.toordinal() + shift) % 7]
                changes.append(off(person, day) if code == "R" else cell(person, day, code, times=NURSING[code]))
        approve(conn, org, sent(conn, org, month, *changes))
        approve(conn, office, sent(conn, office, month, *(
            off(person, day) if day.weekday() > 4 or day in holidays else cell(person, day, "A", times=OFFICE["A"])
            for person in clerks for day in days(month))))

    people = dict(zip((name for name, *_ in NURSES), nurses))
    for name, wishes in WISHES.items():
        plan(conn, org.unit, people[name], NEXT, {NEXT.replace(day=day): code for day, code in wishes.items()}, NURSING)
        result = send_own(conn, org, people[name], NEXT)
        assert "error" not in result, (name, result)
    for number, person in enumerate(clerks[2:]):
        plan(conn, unit, person, NEXT, {day: "R" if day.weekday() > 4 or day in holidays else "A1" if number == 1 else "A"
                                        for day in days(NEXT)}, OFFICE)
        result = send_own(conn, office, person, NEXT)
        assert "error" not in result, result

    clerk = clerks[1]
    named = {table: conn.execute(f"INSERT INTO hr.{table}(name) VALUES (%s) RETURNING {table}_id", (name,)).fetchone()[0]
             for table, name in (("job_title", "管理師"), ("job_duty", "行政人員"), ("employment_type", "正職"))}
    conn.execute("UPDATE hr.employee SET job_title_id = %(job_title)s, job_duty_id = %(job_duty)s, employment_type_id = %(employment_type)s, "
                 "gender = 'M', national_id = 'A100000001' WHERE employee_id = %(id)s", {**named, "id": clerk})
    conn.execute("""UPDATE hr.employee SET mobile_phone = '0900000000', email = 'me@example.com', phone_ext = '1234',
        address_city = '臺中市', address_district = '烏日區', address_detail = '示範路 1 號', birth_date = '1990-01-01' WHERE employee_id = %s""", (clerk,))
    conn.execute("INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest) VALUES (%s, '示範大學', '資訊管理學系', true)", (clerk,))
    kinds = [conn.execute("INSERT INTO hr.license_type(name) VALUES (%s) RETURNING license_type_id", (name,)).fetchone()[0]
             for name in ("急救員證", "護理師證書")]
    conn.execute("INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to) "
                 "VALUES (%s, %s, 'DEMO-0001', %s, %s)", (clerk, kinds[0], date(TODAY.year - 1, 7, 1), date(TODAY.year + 1, 6, 30)))

    # Nobody here has punched, which would fill the home page with 補打卡.
    conn.execute("UPDATE hr.employee SET attendance_required = false, attendance_exception_reason = '示範' WHERE employee_id = ANY(%s)", (nurses + clerks,))
    # 楊小樂 has yet to bind LINE; the local sign-in only takes numbers that start with Z0.
    conn.execute("UPDATE hr.employee SET national_id = 'Z023456789', birth_date = '1990-01-01' WHERE employee_id = %s", (clerks[4],))
    conn.execute("DELETE FROM hr.line_login_session WHERE binding_id IN (SELECT binding_id FROM hr.employee_line_binding WHERE line_user_id = 'first')")
    conn.execute("UPDATE hr.employee_line_binding SET line_user_id = 'first-' || binding_id WHERE line_user_id = 'first'")
    conn.execute("DELETE FROM hr.line_binding_window WHERE line_user_id = 'first'")

    for key, person in (("nurse", nurses[1]), ("head", org.head), ("clerk", clerk), ("chief", org.chief), ("executive", org.executive)):
        sign_in(conn, person, key)
    conn.commit()
    print("units", org.unit, unit, "month", NEXT)
