"""Adds what the pictures of the second half need to the units of seed.py: punches, rosters in force from last month to next
month, requests at every stage, two more units, titles, extensions and calendar entries; see README.md."""
from random import Random

from psycopg.types.json import Jsonb

from seed import (BEFORE, NEXT, OFFICE, THIS, TODAY, WISHES, NURSES, NURSING, SimpleNamespace, add_shift, approve, assign, cell,
                  clerks, connection, datetime, days, department, holidays, nurses, off, office, opened, opening, org,
                  people, rename, sent, sign_in, timedelta)
from test_leave_requests import ask as ask_leave
from test_my_attendance import TAIPEI, at
from test_overtime import submit as ask_overtime
from test_punch_corrections import decide, submit as ask_correction
from test_shift_swaps import covers, swap_submit

LATER = (NEXT + timedelta(days=32)).replace(day=1)
NOW = datetime.now(TAIPEI)
DAY = timedelta(days=1)
chance = Random(7)
pattern = {person: (codes, shift) for person, (_, codes, shift) in zip(nurses, NURSES)}


def code_of(person, day):
    codes, shift = pattern[person]
    return codes[(day.toordinal() + shift) % 7]


def month_of_ward(month, skip=()):
    return [off(person, day) if code_of(person, day) == "R" else cell(person, day, code_of(person, day), times=NURSING[code_of(person, day)])
            for person in nurses for day in days(month) if (person, day) not in skip]


def month_of_office(staff, month, code="A"):
    return [off(person, day) if day.weekday() > 4 or day in holidays else cell(person, day, code, times=OFFICE[code])
            for person in staff for day in days(month)]


def settle(conn, unit, case):
    """The managers' steps of a request: the head, then the chief telling the hospital."""
    for actor, extra in ((unit.head, {}), (unit.chief, {"hospital_action": "notify"})):
        position = conn.execute("SELECT position FROM hr.approval_case_step WHERE case_id = %s AND employee_id = %s AND status = 'waiting'",
                                (int(case), actor)).fetchone()[0]
        done = decide(conn, actor, case, "approve", position, **extra)
        assert "error" not in done, done
    assert done["effective"] is True, done


def case_of(result):
    assert "caseId" in result, result
    return result["caseId"]


with connection() as conn:
    org.conn = org.ward.conn = conn
    ward = org.ward
    # Only the made-up hospital shows in the lists of every unit.
    conn.execute("UPDATE hr.employee SET employment_status = 'resigned', resign_date = %s WHERE department_id = 211", (BEFORE - DAY,))
    conn.execute("UPDATE hr.department SET is_active = false, disabled_on = current_date WHERE department_id = 211")

    for kind, title, first, last, starts, ends, place, content in (
            ("event", "消防演練", 14, 14, "10:00", "11:30", "一樓大廳", "請各單位派一位同仁參加。"),
            ("event", "員工健康檢查", 18, 20, None, None, "二樓健檢中心", "請依單位排定的時段前往。"),
            ("announcement", "停車場施工", 11, 15, None, None, None, "施工期間請改停後方停車場。")):
        conn.execute("INSERT INTO hr.calendar_entry(kind, title, start_date, end_date, start_time, end_time, location, content) "
                     "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                     (kind, title, NEXT.replace(day=first), NEXT.replace(day=last), starts, ends, place, content))

    # Two more units, so that the hospital has something to compare.
    wards = []
    for title, parent, chief, names, code in (("示範門診", org.top, org.chief, ["郭小芬", "洪小玉", "邱小婷"], "A1"),
                                              ("示範總務組", office_top := conn.execute(
                                                  "SELECT parent_id FROM hr.department WHERE department_id = %s", (office.unit,)).fetchone()[0],
                                               office.chief, ["賴大為", "游小恩", "曾大維"], "A")):
        unit = department(conn, parent)
        conn.execute("UPDATE hr.department SET name = %s WHERE department_id = %s", (title, unit))
        staff = [ward.person(department_id=unit) for _ in names]
        for number, (person, name) in enumerate(zip(staff, names)):
            rename(conn, person, name, 41 + 10 * len(wards) + number)
            opened(conn, person, 6 + number)
            opening(conn, person, 60 * (6 + 7 * number))
        assign(conn, unit, staff[0])
        for sort, (kind, times) in enumerate(OFFICE.items(), 1):
            add_shift(conn, unit, kind, [a for a, _ in times], [b for _, b in times], f"{kind} 班", 10 * sort)
        wards.append((SimpleNamespace(unit=unit, head=staff[0], chief=chief, executive=org.executive), staff, code))
    for unit, staff, code in wards:
        for month in (BEFORE, THIS, NEXT):
            approve(conn, unit, sent(conn, unit, month, *month_of_office(staff, month, code)))

    everyone = nurses + clerks + [person for _, staff, _ in wards for person in staff]
    leaders = [org.executive, org.chief, office.chief]
    title_of = {name: conn.execute("SELECT hr_title.job_title_id FROM hr.job_title AS hr_title WHERE name = %s UNION ALL SELECT NULL LIMIT 1",
                                   (name,)).fetchone()[0] or conn.execute(
        "INSERT INTO hr.job_title(name) VALUES (%s) RETURNING job_title_id", (name,)).fetchone()[0]
        for name in ("院長", "主任", "組長", "護理長", "護理師", "管理師")}
    heads = {org.head: "護理長", office.head: "組長", wards[0][0].head: "護理長", wards[1][0].head: "組長",
             org.executive: "院長", org.chief: "主任", office.chief: "主任"}
    for number, person in enumerate(leaders + everyone):
        title = heads.get(person, "護理師" if person in nurses or person in wards[0][1] else "管理師")
        conn.execute("UPDATE hr.employee SET job_title_id = %s, phone_ext = %s, attendance_required = %s, attendance_exception_reason = %s WHERE employee_id = %s",
                     (title_of[title], str(1200 + 3 * number), person not in leaders, "主管免打卡" if person in leaders else None, person))

    wished = {(people[name], NEXT.replace(day=day)) for name, wishes in WISHES.items() for day in wishes}
    approve(conn, org, sent(conn, org, NEXT, *month_of_ward(NEXT, wished)))
    approve(conn, office, sent(conn, office, NEXT, *month_of_office(clerks, NEXT)))

    # Everybody comes a little early and leaves a little late, apart from these days.
    clerk, nurse = clerks[1], people["李小華"]
    worked = [day for day in days(THIS) if day < TODAY and day.weekday() < 5 and day not in holidays]
    if len(worked) < 10:
        raise SystemExit("每月下旬才有足夠的打卡可以拍攝")
    codes = {person: "A" for person in clerks} | {person: code for _, staff, code in wards for person in staff}
    shifts = {person: {} for person in everyone}
    for person in everyone:
        for day in days(THIS):
            code = codes.get(person) or code_of(person, day)
            if day > TODAY or code == "R" or person in codes and (day.weekday() > 4 or day in holidays):
                continue
            times = {**NURSING, **OFFICE}[code]
            shifts[person][day] = at(day, 0, times[0][0]), at(day, 0, times[-1][1])
    own = sorted(shifts[people["吳家明"]]), sorted(shifts[people["劉小雨"]])
    missed = max(day for day in own[1] if day < TODAY)
    odd = {(clerk, worked[-1]): (-8, 132), (clerk, worked[-2]): (-10, 155), (clerk, worked[-3]): (-5, -297), (clerk, worked[-4]): (-7, None),
           (clerk, worked[-6]): (12, 6), (clerk, worked[-9]): (None, 9), (clerk, worked[1]): (-6, 95),
           (people["劉小雨"], missed): (-6, None), (people["吳家明"], missed): (9, 4), (people["吳家明"], own[0][2]): (14, 5),
           (people["許文文"], sorted(shifts[people["許文文"]])[5]): (6, 8), (clerks[3], worked[5]): (21, 4), (clerks[3], worked[7]): (8, 3),
           (wards[1][1][1], worked[4]): (17, 6), (wards[0][1][2], worked[8]): (5, -20)}
    extra = {(people["劉小雨"], own[1][3]): 2.5, (people["林小晴"], sorted(shifts[people["林小晴"]])[4]): 1.5, (clerks[2], worked[2]): 3,
             (clerks[4], worked[6]): 2, (wards[1][1][2], worked[3]): 4, (wards[0][1][1], worked[5]): 1.5}
    for (person, day), hours in extra.items():
        odd[person, day] = (-6, round(hours * 60) + 8)
    for person, found in shifts.items():
        for day, (start, end) in found.items():
            early, late = odd.get((person, day), (-chance.randint(3, 14), chance.randint(2, 14)))
            for moment, minutes in ((start, early), (end, late)):
                if minutes is not None and moment + timedelta(minutes=minutes) <= NOW:
                    ward.punch(person, moment + timedelta(minutes=minutes))
    # Nothing is missing from 陳大文's last month.
    for day in days(BEFORE):
        if day.weekday() < 5 and day not in holidays:
            for hour, minutes in ((8, -chance.randint(3, 14)), (17, chance.randint(2, 14))):
                ward.punch(clerk, at(day, hour) + timedelta(minutes=minutes))
    conn.execute("UPDATE hr.punch_device SET last_seen_at = clock_timestamp() WHERE punch_device_id IN (%s, %s)", (ward.a, ward.b))

    # Older overtime cannot be asked for any more, so it is written as approved.
    for (person, day), hours in {**extra, (clerk, worked[1]): 1.5}.items():
        end = shifts[person][day][1]
        unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
        case = conn.execute("INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, submitted_at, closed_at) "
                            "VALUES ('overtime', %s, %s, 'employee', 'approved', %s, %s) RETURNING case_id",
                            (person, unit, end + timedelta(hours=14), end + timedelta(hours=20))).fetchone()[0]
        conn.execute("INSERT INTO hr.overtime_request(case_id, employee_id, work_date, starts_at, ends_at, compensation, reason, snapshot) "
                     "VALUES (%s, %s, %s, %s, %s, %s, '月底盤點', '{}')",
                     (case, person, day, end, end + timedelta(hours=hours), "pay" if hours == 4 else "comp_leave"))

    # 陳大文: overtime and an afternoon off that are approved, and a clock-in put right.
    settle(conn, office, case_of(ask_overtime(conn, clerk, at(worked[-2], 17), at(worked[-2], 19, 30), reason="系統更新")))
    settle(conn, office, case_of(ask_leave(conn, clerk, at(worked[-3], 13), at(worked[-3], 17), kind="personal", reason="家中有事", lateReason="臨時需要處理")))
    settle(conn, office, case_of(ask_correction(conn, clerk, worked[-9], inAt=worked[-9].isoformat() + "T07:55")))

    # 李小華: two days off that are approved, and two colleagues waiting for an answer.
    ahead = [day for day in days(NEXT) if day.day > 4]
    pair = next(day for day in ahead if code_of(nurse, day) == code_of(nurse, day + DAY) == "D")
    settle(conn, org, case_of(ask_leave(conn, nurse, at(pair, 8), at(pair + DAY, 16), kind="annual", reason="家庭旅遊")))

    def first(tries):
        for attempt in tries:
            with conn.transaction():
                result = attempt()
            if "caseId" in result:
                return result
        raise AssertionError(result)

    asker, swapper = people["張心怡"], people["劉小雨"]
    hours_of = {"D": (8, 16), "E": (16, 24), "N": (0, 8)}
    first(lambda day=day: ask_leave(conn, asker, *(at(day, hour) for hour in hours_of[code_of(asker, day)]), kind="personal",
                                    reason="家中有事", substitutes=covers((day, nurse)))
          for day in ahead if day > pair + 3 * DAY and code_of(asker, day) != "R" and code_of(nurse, day) == "R")
    first(lambda day=day, other=other: swap_submit(conn, swapper, day, nurse, other, reason="參加婚禮")
          for day in ahead if day > pair + 3 * DAY and code_of(swapper, day) != "R" and code_of(nurse, day) == "R"
          for other in ahead if other > pair + 3 * DAY and code_of(nurse, other) != "R" and code_of(swapper, other) == "R")

    # What 王小美 finds to approve, then what 蘇小青 does.
    case_of(ask_correction(conn, people["劉小雨"], missed, outAt=missed.isoformat() + "T16:05"))
    late = people["周小玲"]
    case_of(first(lambda day=day: ask_leave(conn, late, at(day, 0), at(day, 8), kind="sick", reason="回診") for day in ahead if code_of(late, day) == "N"))
    busy = people["林小晴"]
    waiting = [first(lambda day=day: ask_overtime(conn, person, at(day, end), at(day, end + 2), reason="支援夜間急診") for day in ahead if code_of(person, day) == code)
               for person, code, end in ((people["王小美"], "D", 16), (nurse, "D", 16))]
    sent(conn, org, LATER, *month_of_ward(LATER))

    for key, person in (("office", office.head), ("ward", people["蔡小晴"])):
        sign_in(conn, person, key)
    conn.commit()
    print("second half", {"pair": str(pair), "worked": [str(day) for day in worked[-9:]], "missed": str(missed)})
