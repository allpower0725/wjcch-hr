"""Exercise 加班 (overtime): what is counted from the punches, the requests and their limits, the corrections of missing
punches and every place that lists them, with synthetic units in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import re
from threading import Barrier

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_email_notifications import due
from test_employee_maintenance import WEB_ROLES, department, employee, isolated_db, make_admin, sign_in, token_hash
from test_feature_access import connection
from test_leave_requests import taken, today
from test_my_attendance import PAST, TAIPEI, Ward, at, judge_breaks_from, minute_now, when
from test_my_attendance import attendance, by_date, ends, roles
from test_punch_corrections import Org, correction, decide, ids, review, stamp, steps

DAY = timedelta(days=1)


def overtime(conn, person, starts, ends, status="approved", compensation="comp_leave", work_date=None, reason="協助盤點"):
    """An overtime case written straight into the tables, for the calculations that only read them."""
    unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
    case = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, closed_at)
        VALUES ('overtime', %s, %s, 'employee', %s, CASE WHEN %s <> 'submitted' THEN statement_timestamp() END)
        RETURNING case_id
    """, (person, unit, status, status)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.overtime_request(case_id, employee_id, work_date, starts_at, ends_at, compensation, reason, snapshot)
        VALUES (%s, %s, coalesce(%s, hr.overtime_work_date(%s, %s, %s)), %s, %s, %s, %s, '{}')
    """, (case, person, work_date, person, starts, ends, starts, ends, compensation, reason))
    return case


def overtime_fix(conn, person, case, in_at=None, out_at=None, status="approved", reason="忘記打卡"):
    """A correction of an overtime case written straight into the tables."""
    unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
    fix = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, closed_at)
        VALUES ('overtime_correction', %s, %s, 'employee', %s, CASE WHEN %s <> 'submitted' THEN statement_timestamp() END)
        RETURNING case_id
    """, (person, unit, status, status)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.overtime_correction(case_id, overtime_case_id, employee_id, in_at, out_at, reason, snapshot)
        VALUES (%s, %s, %s, %s, %s, %s, '{}')
    """, (fix, case, person, in_at, out_at, reason))
    return fix


def shift_fix(conn, person, day, starts, ends, in_at=None, out_at=None):
    """An approved 補打卡 of the day's shift."""
    unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
    fix = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, closed_at)
        VALUES ('punch_correction', %s, %s, 'employee', 'approved', statement_timestamp()) RETURNING case_id
    """, (person, unit)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.punch_correction(case_id, employee_id, work_date, snapshot, shift_start, shift_end, in_at, out_at,
          reason) VALUES (%s, %s, %s, '{}', %s, %s, %s, %s, '忘記打卡')
    """, (fix, person, day, starts, ends, in_at, out_at))
    return fix


def results(conn, person, first, last=None, extra=None):
    """{case: (work date, result)} for the overtime of the work dates first to last."""
    return {case: (day, result) for case, day, result in conn.execute(
        "SELECT case_id, work_date, result FROM hr.overtime_results(%s, %s, %s, %s)",
        (person, first, last or first, extra)).fetchall()}


def result_of(conn, person, case):
    day = conn.execute("SELECT work_date FROM hr.overtime_request WHERE case_id = %s", (case,)).fetchone()[0]
    return results(conn, person, day)[case][1]


def counted(result):
    return result["state"], result["minutes"], result["apply"]


def test_results_follow_the_examples(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    examples = [  # work day, overtime, punches, what is counted
        (True, (17, 19), [(7, 55), (19, 3)], ("counted", 120, [])),
        (True, (17, 19), [(7, 55), (18, 47)], ("counted", 107, ["out"])),
        (True, (17, 19), [(7, 55), (17, 2)], ("counted", 0, ["out"])),
        (True, (20, 22), [(7, 55), (17, 3), (20, 5), (22, 10)], ("counted", 115, ["in"])),
        (False, (9, 12), [(8, 50), (12, 5)], ("counted", 180, [])),
        (False, (9, 12), [(8, 50)], ("missing", 0, ["out"])),
    ]
    cases = []
    for index, (works, (start, end), punches, _) in enumerate(examples):
        day = PAST + index * 2 * DAY
        if works:
            ward.day_shift(person, day)
        for hour, minute in punches:
            ward.punch(person, at(day, hour, minute, 30))
        cases.append(overtime(conn, person, at(day, start), at(day, end)))
    found = results(conn, person, PAST, PAST + 12 * DAY)
    assert list(found) == cases
    for index, (case, (*_, expected)) in enumerate(zip(cases, examples)):
        assert (found[case][0], counted(found[case][1])) == (PAST + index * 2 * DAY, expected)
    first, fourth, sixth = (found[cases[index]][1] for index in (0, 3, 5))
    # The clock-in belongs to the shift, so overtime after it only shows the clock-out.
    assert first["inAt"] is None and when(first["outAt"]) == at(PAST, 19, 3)
    assert (when(fourth["inAt"]), when(fourth["outAt"])) == (at(PAST + 6 * DAY, 20, 5), at(PAST + 6 * DAY, 22, 10))
    assert (when(sixth["inAt"]), sixth["outAt"]) == (at(PAST + 10 * DAY, 8, 50), None)
    assert results(conn, person, PAST + DAY) == {}


def test_a_minute_or_two_is_not_overtime(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    for offset, minute, minutes in ((0, 4, 0), (1, 5, 5)):
        day = PAST + offset * DAY
        ward.day_shift(person, day)
        ward.punch(person, at(day, 7, 55))
        ward.punch(person, at(day, 17, minute, 59))
        assert result_of(conn, person, overtime(conn, person, at(day, 17), at(day, 19)))["minutes"] == minutes


def test_overtime_before_the_shift_needs_the_clock_in(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    for day in (PAST, PAST + DAY):
        ward.day_shift(person, day)
        ward.punch(person, at(day, 17, 2))
    ward.punch(person, at(PAST, 6, 10))
    came = result_of(conn, person, overtime(conn, person, at(PAST, 6), at(PAST, 8)))
    assert counted(came) == ("counted", 110, ["in"])
    assert (when(came["inAt"]), came["outAt"]) == (at(PAST, 6, 10), None)
    missing = overtime(conn, person, at(PAST + DAY, 6), at(PAST + DAY, 8))
    assert counted(result_of(conn, person, missing)) == ("missing", 0, ["in"])


def test_chain_and_gap(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    for offset, left, late in ((0, (22, 3), 0), (1, (22, 40), 40)):
        day = PAST + offset * DAY
        ward.day_shift(person, day)
        ward.punch(person, at(day, 7, 55))
        ward.punch(person, at(day, *left))
        cases = [overtime(conn, person, at(day, 17), at(day, 19)), overtime(conn, person, at(day, 20), at(day, 22))]
        found = results(conn, person, day)
        assert [found[case][1]["minutes"] for case in cases] == [120, 120]
        assert [found[case][1]["lateMinutes"] for case in cases] == [0, late]
        assert [found[case][1]["earlyMinutes"] for case in cases] == [0, 0]


def test_early_arrival_shows_on_the_first_of_a_day_off(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    for hour, minute in ((8, 30), (15, 2)):
        ward.punch(person, at(PAST, hour, minute))
    cases = [overtime(conn, person, at(PAST, 9), at(PAST, 11)), overtime(conn, person, at(PAST, 13), at(PAST, 15))]
    found = results(conn, person, PAST)
    assert [(found[case][1]["minutes"], found[case][1]["earlyMinutes"], found[case][1]["lateMinutes"])
            for case in cases] == [(120, 30, 0), (120, 0, 0)]


def test_between_two_shifts_joins_the_nearer_one(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.day_shift(person, PAST)
    ward.shift(person, PAST + DAY, (at(PAST + DAY, 0), at(PAST + DAY, 8)))
    for moment in (at(PAST, 7, 55), at(PAST, 18, 2), at(PAST, 23, 50), at(PAST + DAY, 8, 5)):
        ward.punch(person, moment)
    assert result_of(conn, person, overtime(conn, person, at(PAST, 17), at(PAST, 22)))["minutes"] == 62


def test_split_shift_stays_split(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST)
    ward = Ward(conn)
    person = ward.person()
    ward.shift(person, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 17), at(PAST, 21)))
    for hour, minute in ((7, 55), (14, 3), (16, 55), (21, 2)):
        ward.punch(person, at(PAST, hour, minute))
    assert counted(result_of(conn, person, overtime(conn, person, at(PAST, 12), at(PAST, 14)))) == ("counted", 120, [])


def test_overtime_that_fills_a_long_break_joins_the_parts(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST - DAY)
    ward = Ward(conn)

    def split(asked, punches):
        person = ward.person()
        ward.shift(person, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 17), at(PAST, 21)))
        for hour, minute in punches:
            ward.punch(person, at(PAST, hour, minute))
        return person, [overtime(conn, person, at(PAST, *first), at(PAST, *last)) for first, last in asked]

    def seen(person, cases):
        day = by_date(attendance(conn, person, PAST, PAST))[PAST]
        return ends(day), len(day["shift"].get("breaks", [])), [counted(result_of(conn, person, case)) for case in cases]

    whole = (("ok", at(PAST, 7, 55), None), ("ok", at(PAST, 21, 2), None))
    stayed = [(7, 55), (21, 2)]
    for asked, punches, minutes in (
        ([((12, 0), (17, 0))], stayed, [300]),
        ([((12, 0), (17, 0))], [(7, 55), (17, 0), (21, 2)], [300]),
        ([((12, 0), (17, 0))], [(7, 55), (12, 1), (16, 58), (21, 2)], [300]),
        # Up to 30 minutes may be left on either side of the overtime and between two pieces of it.
        ([((12, 30), (17, 0))], stayed, [270]),
        ([((12, 30), (16, 30))], stayed, [240]),
        ([((12, 0), (14, 0)), ((14, 30), (17, 0))], stayed, [120, 150]),
    ):
        assert seen(*split(asked, punches)) == (whole, 0, [("counted", n, []) for n in minutes])

    # A longer rest is still punched.
    for asked in ([((12, 35), (17, 0))], [((12, 0), (16, 25))], [((12, 0), (14, 0)), ((14, 35), (17, 0))]):
        assert seen(*split(asked, stayed))[1] == 1
    assert seen(*split([], stayed))[1] == 1

    # Leaving early or forgetting an end stays with the shift; the overtime inside it counts as approved.
    assert seen(*split([((12, 0), (17, 0))], [(21, 2)])) == (
        (("missing", None, None), whole[1]), 0, [("counted", 300, [])])


def test_only_approved_overtime_fills_a_break(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST - DAY)
    ward = Ward(conn)
    person = ward.person()
    ward.shift(person, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 17), at(PAST, 21)))
    for hour, minute in ((7, 55), (21, 2)):
        ward.punch(person, at(PAST, hour, minute))
    before = attendance(conn, person, PAST, PAST)
    for status in ("submitted", "returned", "withdrawn"):
        case = overtime(conn, person, at(PAST, 12), at(PAST, 17), status=status)
        assert attendance(conn, person, PAST, PAST) == before
        # Its approver sees what it will come to.
        assert counted(results(conn, person, PAST, extra=case)[case][1]) == ("counted", 300, [])
    other = ward.person()
    overtime(conn, other, at(PAST, 12), at(PAST, 17))
    assert attendance(conn, person, PAST, PAST) == before


def test_leave_beside_overtime_that_fills_a_break(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST - DAY)
    ward = Ward(conn)
    for leave, punches, first, last in (((17, 21), [(7, 55), (17, 4)], (7, 55), (17, 4)),
                                        ((8, 12), [(11, 58), (21, 2)], (11, 58), (21, 2))):
        person = ward.person()
        ward.shift(person, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 17), at(PAST, 21)))
        taken(conn, person, at(PAST, leave[0]), at(PAST, leave[1]))
        for hour, minute in punches:
            ward.punch(person, at(PAST, hour, minute))
        case = overtime(conn, person, at(PAST, 12), at(PAST, 17))
        assert counted(result_of(conn, person, case)) == ("counted", 300, [])
        assert shifts_of(conn, person, PAST) == [(("ok", at(PAST, *first), None), ("ok", at(PAST, *last), None))]


def test_overtime_in_a_short_break_needs_no_punch_of_its_own(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.day_shift(person, PAST)
    for hour, minute in ((7, 55), (17, 3)):
        ward.punch(person, at(PAST, hour, minute))
    assert counted(result_of(conn, person, overtime(conn, person, at(PAST, 12), at(PAST, 13)))) == ("counted", 60, [])


def test_roster_and_leave_change_the_result(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.shift(person, PAST, (at(PAST, 8), at(PAST, 18)))
    ward.punch(person, at(PAST, 7, 55))
    ward.punch(person, at(PAST, 19, 3))
    assert result_of(conn, person, overtime(conn, person, at(PAST, 17), at(PAST, 19)))["minutes"] == 60

    day = PAST + 2 * DAY
    ward.day_shift(person, day)
    taken(conn, person, at(day, 13), at(day, 17))
    for hour, minute in ((7, 55), (12, 2), (19, 5)):
        ward.punch(person, at(day, hour, minute))
    assert counted(result_of(conn, person, overtime(conn, person, at(day, 17), at(day, 19)))) == ("missing", 0, ["in"])


def test_approved_corrections_come_first(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.day_shift(person, PAST)
    ward.punch(person, at(PAST, 7, 55))
    case = overtime(conn, person, at(PAST, 17), at(PAST, 19))
    assert counted(result_of(conn, person, case)) == ("missing", 0, ["out"])
    shift_fix(conn, person, PAST, at(PAST, 8), at(PAST, 17), out_at=at(PAST, 19))
    by_shift = result_of(conn, person, case)
    assert (counted(by_shift), by_shift["outCorrected"]) == (("counted", 120, []), True)
    waiting = overtime_fix(conn, person, case, out_at=at(PAST, 18, 40), status="submitted")
    assert result_of(conn, person, case)["pending"] == {"out": str(waiting)}
    overtime_fix(conn, person, case, out_at=at(PAST, 18, 30))
    own = result_of(conn, person, case)
    assert (own["minutes"], own["outCorrected"], when(own["outAt"])) == (90, True, at(PAST, 18, 30))
    # An end that was corrected once is not asked for again.
    assert own["apply"] == []


def test_correcting_the_shift_keeps_the_overtime_punched(isolated_db):
    """A shift takes punches from 2 hours before to 4 hours after it, so one at the far end of overtime leaves it without;
    correcting the shift to its own time must not take away the overtime that punch proves."""
    conn = isolated_db
    ward = Ward(conn)
    after, before = ward.person(), ward.person()
    for person, *punches in ((after, (7, 55), (21, 3)), (before, (5, 55), (17, 3))):
        ward.day_shift(person, PAST)
        for hour, minute in punches:
            ward.punch(person, at(PAST, hour, minute))
    late = overtime(conn, after, at(PAST, 17), at(PAST, 21))
    early = overtime(conn, before, at(PAST, 6), at(PAST, 8))
    assert counted(result_of(conn, after, late)) == ("counted", 240, [])
    assert counted(result_of(conn, before, early)) == ("counted", 120, [])
    shift_fix(conn, after, PAST, at(PAST, 8), at(PAST, 17), out_at=at(PAST, 17))
    shift_fix(conn, before, PAST, at(PAST, 8), at(PAST, 17), in_at=at(PAST, 8))
    late, early = result_of(conn, after, late), result_of(conn, before, early)
    assert (counted(late), when(late["outAt"]), late["outCorrected"]) == (("counted", 240, []), at(PAST, 21, 3), False)
    assert (counted(early), when(early["inAt"]), early["inCorrected"]) == (("counted", 120, []), at(PAST, 5, 55), False)
    # The overtime's own correction still comes before the punch.
    other = overtime(conn, after, at(PAST - DAY, 17), at(PAST - DAY, 21))
    ward.day_shift(after, PAST - DAY)
    ward.punch(after, at(PAST - DAY, 21, 3))
    overtime_fix(conn, after, other, out_at=at(PAST - DAY, 20))
    own = result_of(conn, after, other)
    assert (own["minutes"], own["outCorrected"]) == (180, True)


def shifts_of(conn, person, *days):
    """Both ends of the shift of each day, the same whether the day is asked for alone or with those around it."""
    found = by_date(attendance(conn, person, days[0] - 2 * DAY, days[-1] + 2 * DAY))
    for day in days:
        assert by_date(attendance(conn, person, day, day))[day] == found[day]
    return [ends(found[day]) for day in days]


def test_the_shift_takes_the_punches_of_the_overtime_it_joins(org):
    conn, ward = org.conn, org.ward
    after, before = org.staff, org.other
    day = today() - 3 * DAY
    for person, *punches in ((after, (7, 55), (21, 3)), (before, (4, 55), (17, 3))):
        ward.day_shift(person, day)
        for hour, minute in punches:
            ward.punch(person, at(day, hour, minute))
    late = overtime(conn, after, at(day, 17), at(day, 21), status="submitted")
    early = overtime(conn, before, at(day, 5), at(day, 8), status="submitted")
    # Nothing changes before the overtime is approved.
    assert shifts_of(conn, after, day) == [(("ok", at(day, 7, 55), None), ("missing", None, None))]
    assert shifts_of(conn, before, day) == [(("missing", None, None), ("ok", at(day, 17, 3), None))]
    conn.execute("""
        UPDATE hr.approval_case SET status = 'approved', closed_at = statement_timestamp()
        WHERE case_id = ANY(%s)""", ([late, early],))
    assert shifts_of(conn, after, day) == [(("ok", at(day, 7, 55), None), ("ok", at(day, 21, 3), None))]
    assert shifts_of(conn, before, day) == [(("ok", at(day, 4, 55), None), ("ok", at(day, 17, 3), None))]
    assert roles(by_date(attendance(conn, after, day, day))[day]) == [("in", at(day, 7, 55)), ("out", at(day, 21, 3))]
    for person, case, minutes in ((after, late, 240), (before, early, 180)):
        assert counted(result_of(conn, person, case)) == ("counted", minutes, [])
        assert attention(conn, person, "corrections") == []
        assert correction(conn, person, "corrections", month=day.strftime("%Y-%m"))["shifts"] == []


def test_overtime_past_midnight_belongs_to_the_shift_before(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.shift(person, PAST, (at(PAST, 16), at(PAST + DAY, 0)))
    for moment in (at(PAST, 15, 55), at(PAST + DAY, 6, 4)):
        ward.punch(person, moment)
    overtime(conn, person, at(PAST + DAY, 0), at(PAST + DAY, 2))
    overtime(conn, person, at(PAST + DAY, 4), at(PAST + DAY, 6))
    assert shifts_of(conn, person, PAST) == [(("ok", at(PAST, 15, 55), None), ("ok", at(PAST + DAY, 6, 4), None))]


def test_the_next_shift_keeps_its_own_punches_after_overtime(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    after = PAST + DAY
    ward.day_shift(person, PAST)
    ward.shift(person, after, (at(after, 0), at(after, 8)))
    for moment in (at(PAST, 7, 55), at(PAST, 22, 33), at(PAST, 23, 50), at(after, 8, 5)):
        ward.punch(person, moment)
    case = overtime(conn, person, at(PAST, 17), at(PAST, 22, 30))
    assert shifts_of(conn, person, PAST, after) == [
        (("ok", at(PAST, 7, 55), None), ("ok", at(PAST, 22, 33), None)),
        (("ok", at(PAST, 23, 50), None), ("ok", at(after, 8, 5), None))]
    assert result_of(conn, person, case)["minutes"] == 330


def test_overtime_on_its_own_keeps_its_punches_from_the_shift(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    ward.day_shift(person, PAST)
    for hour, minute in ((7, 55), (19, 3), (21, 55), (23, 2)):
        ward.punch(person, at(PAST, hour, minute))
    cases = [overtime(conn, person, at(PAST, 17), at(PAST, 19)), overtime(conn, person, at(PAST, 22), at(PAST, 23))]
    assert shifts_of(conn, person, PAST) == [(("ok", at(PAST, 7, 55), None), ("ok", at(PAST, 19, 3), None))]
    assert [result_of(conn, person, case)["minutes"] for case in cases] == [120, 60]
    # Overtime 3 hours or more from a shift leaves the shift as it was.
    day = PAST + 3 * DAY
    ward.day_shift(person, day)
    for hour, minute in ((7, 55), (20, 30)):
        ward.punch(person, at(day, hour, minute))
    before = attendance(conn, person, day, day)
    overtime(conn, person, at(day, 20), at(day, 22))
    assert attendance(conn, person, day, day) == before


def test_overtime_in_a_long_break_moves_where_the_break_is_shared(isolated_db):
    conn = isolated_db
    judge_breaks_from(conn, PAST)
    ward = Ward(conn)
    person = ward.person()
    ward.shift(person, PAST, (at(PAST, 8), at(PAST, 12)), (at(PAST, 16), at(PAST, 20)))
    for hour, minute in ((7, 55), (14, 3), (15, 55), (20, 2)):
        ward.punch(person, at(PAST, hour, minute))
    overtime(conn, person, at(PAST, 12), at(PAST, 14))
    [rest] = by_date(attendance(conn, person, PAST, PAST))[PAST]["shift"]["breaks"]
    assert [(rest[end]["state"], when(rest[end]["at"])) for end in ("out", "in")] == [
        ("ok", at(PAST, 14, 3)), ("ok", at(PAST, 15, 55))]


def test_the_clock_out_is_judged_once_the_overtime_is_over(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    now, hour = five(minute_now()), timedelta(hours=1)
    working, done = ward.person(), ward.person()
    for person in (working, done):
        starts = now - 9 * hour
        ward.shift(person, starts.date(), (starts, now - 3 * hour))
        ward.punch(person, starts - timedelta(minutes=5))
    day = (now - 9 * hour).date()
    overtime(conn, working, now - 3 * hour, now + hour)
    overtime(conn, done, now - 3 * hour, now - hour)
    [(_, waiting)], [(_, missing)] = shifts_of(conn, working, day), shifts_of(conn, done, day)
    assert (waiting[0], missing[0]) == ("pending", "missing")
    ward.punch(working, now - timedelta(minutes=1))
    assert shifts_of(conn, working, day)[0][1][:2] == ("ok", now - timedelta(minutes=1))


def five(moment):
    """The last full five minutes."""
    return moment - timedelta(minutes=moment.minute % 5)


def test_states(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    now = five(minute_now())
    first, last = (now - 2 * DAY).date(), (now + 2 * DAY).date()

    def state_of(person, starts, ends, extra=False):
        case = overtime(conn, person, starts, ends, status="submitted" if extra else "approved")
        found = results(conn, person, first, last, case if extra else None)
        return found[case][1]

    hour = timedelta(hours=1)
    assert counted(state_of(ward.person(), now - hour, now + hour)) == ("upcoming", 0, [])
    assert counted(state_of(ward.person(), now - 2 * hour, now - timedelta(minutes=5))) == ("pending", 0, [])
    assert counted(state_of(ward.person(), now - 3 * hour, now - hour)) == ("missing", 0, ["in", "out"])
    # A request still being approved is only judged when asked for by number.
    waiting = ward.person()
    assert counted(state_of(waiting, now - 3 * hour, now - hour, extra=True)) == ("missing", 0, ["in", "out"])
    assert results(conn, waiting, first, last) == {}

    assert counted(state_of(ward.person(account=False), now - 3 * hour, now - hour)) == ("no_account", 0, [])
    exempt = ward.person(attendance_required=False, attendance_exception_reason="合成免打卡")
    assert counted(state_of(exempt, now - 3 * hour, now - hour)) == ("counted", 120, [])
    assert counted(state_of(exempt, now + hour, now + 2 * hour)) == ("upcoming", 0, [])

    # The clock-out closes the whole stretch: the first of two is not judged before the second is over.
    chained = ward.person()
    first_of_two = overtime(conn, chained, now - 3 * hour, now - hour)
    overtime(conn, chained, now, now + hour)
    assert counted(results(conn, chained, first, last)[first_of_two][1]) == ("pending", 0, [])

    behind = ward.device("C", now - hour)
    assert counted(state_of(ward.person(devices=[behind]), now - 3 * hour, now - hour)) == ("pending", 0, [])


def work_date(conn, person, starts, ends):
    return conn.execute("SELECT hr.overtime_work_date(%s, %s, %s)", (person, starts, ends)).fetchone()[0]


def test_work_date(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    d = [PAST + offset * DAY for offset in range(12)]

    night = ward.person()
    ward.shift(night, d[1], (at(d[1], 0), at(d[1], 8)))
    assert work_date(conn, night, at(d[1], 8), at(d[1], 10)) == d[1]
    ward.shift(night, d[3], (at(d[3], 22), at(d[4], 8)))
    assert work_date(conn, night, at(d[4], 8), at(d[4], 10)) == d[3]
    assert work_date(conn, night, at(d[4], 11), at(d[4], 12)) == d[4]
    ward.shift(night, d[6], (at(d[6], 16), at(d[7], 0)))
    assert work_date(conn, night, at(d[7], 0), at(d[7], 2)) == d[6]
    ward.day_shift(night, d[8])
    assert work_date(conn, night, at(d[9], 9), at(d[9], 12)) == d[9]

    turn = ward.person()
    ward.shift(turn, d[3], (at(d[3], 22), at(d[4], 8)))
    ward.shift(turn, d[4], (at(d[4], 10), at(d[4], 18)))
    assert work_date(conn, turn, at(d[4], 9, 30), at(d[4], 10)) == d[4]
    # Leave throughout the night before leaves nothing to follow on from.
    away = ward.person()
    ward.shift(away, d[3], (at(d[3], 22), at(d[4], 8)))
    taken(conn, away, at(d[3], 22), at(d[4], 8))
    assert work_date(conn, away, at(d[4], 8), at(d[4], 10)) == d[4]


def test_tables_reject_bad_rows(isolated_db):
    conn = isolated_db
    person = Ward(conn).person()
    starts = at(PAST, 17)
    good = overtime(conn, person, starts, at(PAST, 19))
    fine = overtime(conn, person, starts, starts + DAY, reason="盤" * 200)
    assert fine > good

    def refused(write, constraint):
        with pytest.raises(psycopg.errors.CheckViolation) as error, conn.transaction():
            write()
        assert error.value.diag.table_name == constraint

    for fields in (
        {"starts": at(PAST, 17, 1)}, {"ends": at(PAST, 19, 3)}, {"starts": at(PAST, 17, 0, 30)},
        {"ends": starts + DAY + timedelta(minutes=5)}, {"ends": starts}, {"reason": ""}, {"reason": "  "},
        {"reason": "盤" * 201}, {"compensation": "money"}, {"work_date": PAST + DAY}, {"work_date": PAST - 2 * DAY},
    ):
        values = {"starts": starts, "ends": at(PAST, 19), **fields}
        refused(lambda: overtime(conn, person, values.pop("starts"), values.pop("ends"), **values), "overtime_request")
    for fields in (
        {}, {"in_at": at(PAST, 19), "out_at": at(PAST, 19)}, {"out_at": at(PAST, 19, 0, 1)},
        {"out_at": at(PAST, 19), "reason": ""}, {"out_at": at(PAST, 19), "reason": "忘" * 201},
    ):
        refused(lambda: overtime_fix(conn, person, good, **fields), "overtime_correction")


def start_from(conn, day):
    """Overtime is taken from a fixed day on; the test's own transaction moves it."""
    source = conn.execute("SELECT pg_get_functiondef('hr.overtime_start_date()'::regprocedure)").fetchone()[0]
    changed, count = re.subn(r"DATE '\d{4}-\d{2}-\d{2}'", f"DATE '{day.isoformat()}'", source)
    assert count == 1
    conn.execute(changed)


@pytest.fixture
def org(isolated_db):
    """The synthetic organisation, with overtime taken for a year already."""
    start_from(isolated_db, today() - timedelta(days=365))
    return Org(isolated_db)


def ask(conn, actor, action, switch=None, **fields):
    return conn.execute("SELECT hr.overtime_request_request(%s, %s, %s)",
                        (actor, Jsonb({"action": action, **fields}), switch)).fetchone()[0]


def quote(conn, actor, starts, ends, **fields):
    return ask(conn, actor, "overtimeQuote", startsAt=stamp(starts), endsAt=stamp(ends), **fields)


def submit(conn, actor, starts, ends, **fields):
    return ask(conn, actor, "overtimeSubmit", startsAt=stamp(starts), endsAt=stamp(ends),
               **{"compensation": "comp_leave", "reason": "月底盤點", **fields})


def refused(conn, actor, starts, ends, message, **fields):
    """The same sentence keeps the request from being sent and is shown while it is filled in."""
    assert quote(conn, actor, starts, ends, **fields)["problem"] == message
    assert submit(conn, actor, starts, ends, **fields) == {"status": 422, "error": message}


def listing(conn, actor, day):
    return ask(conn, actor, "overtimes", month=day.strftime("%Y-%m"))


def next_month(day, count=1):
    for _ in range(count):
        day = (day.replace(day=1) + timedelta(days=32)).replace(day=1)
    return day


def test_nothing_before_the_start_date(org):
    conn, ward, person = org.conn, org.ward, org.staff
    start_from(conn, today() - DAY)
    for offset in range(-3, 3):
        ward.day_shift(person, today() + offset * DAY)
    before = today() - 2 * DAY
    refused(conn, person, at(before, 17), at(before, 19),
            f"加班申請自 {(today() - DAY).month} 月 {(today() - DAY).day} 日起使用，之前的加班請依原方式登記。")
    assert submit(conn, person, at(today() - DAY, 17), at(today() - DAY, 19))["caseId"]
    found = listing(conn, person, today())
    assert found["startDate"] == found["days"][0]["date"] == (today() - DAY).isoformat()


def test_submit_before_and_after(org):
    conn, ward, person = org.conn, org.ward, org.staff
    for offset in (1, -3, -7, -8):
        ward.day_shift(person, today() + offset * DAY)
    for offset, late in ((1, False), (-3, True), (-7, True)):
        day = today() + offset * DAY
        asked = quote(conn, person, at(day, 17), at(day, 19))
        assert (asked["workDate"], asked["minutes"], asked["late"], asked["problem"]) == (
            day.isoformat(), 120, late, None)
        case = submit(conn, person, at(day, 17), at(day, 19), compensation="pay", reason="  盤點 ")["caseId"]
        assert conn.execute("""
            SELECT work_date, starts_at, ends_at, compensation, reason, (snapshot->>'late')::boolean,
              jsonb_array_length(snapshot->'shift'->'segments'), snapshot->'usage'->'dayMinutes'
            FROM hr.overtime_request WHERE case_id = %s
        """, (int(case),)).fetchone() == (day, at(day, 17), at(day, 19), "pay", "盤點", late, 2, 600)
    day = today() - 8 * DAY
    refused(conn, person, at(day, 17), at(day, 19), "只能補申請 7 天內的加班。")


def test_submit_refuses(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() + 3 * DAY
    ward.day_shift(person, day)
    ward.shift(person, day + DAY, (at(day + DAY, 20), at(day + 2 * DAY, 4)))
    evening = at(day, 17), at(day, 19)

    refused(conn, person, at(day, 17, 1), at(day, 19), "加班時間以 5 分鐘為一格。")
    refused(conn, person, at(day, 17), at(day, 17), "結束時間要晚於開始時間。")
    refused(conn, person, at(day, 17), at(day + DAY, 17, 5), "一件加班最多 24 小時。")
    refused(conn, person, *evening, "找不到可重新送出的退回案件。", previousCaseId="12345")
    far = next_month(today(), 4)
    refused(conn, person, at(far, 17), at(far, 19), f"{far.month} 月班表尚未生效，不能申請加班。")

    refused(conn, person, at(day, 16, 30), at(day, 19), "加班時間與班次重疊。")
    refused(conn, person, at(day, 7), at(day, 8, 5), "加班時間與班次重疊。")
    refused(conn, person, at(day + 2 * DAY, 3), at(day + 2 * DAY, 6), "加班時間與班次重疊。")
    assert quote(conn, person, at(day, 12), at(day, 13))["problem"] is None

    first = submit(conn, person, *evening)["caseId"]
    refused(conn, person, at(day, 18, 55), at(day, 20), "加班時間與另一件加班重疊。")
    assert quote(conn, person, at(day, 19), at(day, 20))["problem"] is None
    # A case that ended without being approved takes no time.
    for status in ("returned", "rejected", "withdrawn"):
        conn.execute("UPDATE hr.approval_case SET status = %s, closed_at = statement_timestamp() "
                     "WHERE case_id = %s", (status, int(first)))
        assert quote(conn, person, *evening)["problem"] is None

    away = org.other
    ward.day_shift(away, day)
    unit = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, closed_at)
        VALUES ('leave', %s, %s, 'employee', 'approved', statement_timestamp()) RETURNING case_id
    """, (away, org.unit)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, by_day)
        VALUES (%s, %s, 'maternity', %s, %s, 0, '[]', true)
    """, (unit, away, at(day, 0), at(day + 30 * DAY, 0)))
    refused(conn, away, at(day, 17), at(day, 19), "長假期間不能申請加班。")

    assert submit(conn, person, *evening, compensation="money") == {"status": 422, "error": "請選擇補休或加班費。"}
    for reason in ("", " 　", "盤" * 201):
        assert submit(conn, person, *evening, reason=reason) == {"status": 422, "error": "請填寫加班原因，最多 200 字。"}
    assert ask(conn, person, "overtimeQuote", startsAt=f"{day} 17:00", endsAt=stamp(evening[1])) == {
        "status": 422, "error": "請檢查加班時間。"}
    assert ask(conn, person, "overtimeSubmit") == {"status": 422, "error": "請檢查加班時間。"}
    assert ask(conn, person, "dance") == {"status": 400, "error": "請檢查加班操作。"}


def usage(conn, person, day, minutes=0):
    return conn.execute("SELECT hr.overtime_usage(%s, %s, %s)", (person, day, minutes)).fetchone()[0]


def test_limits_of_the_day(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() + 2 * DAY
    ward.day_shift(person, day)
    exact = quote(conn, person, at(day, 17), at(day, 21))
    assert exact["problem"] is None
    assert exact["usage"] == {"shiftMinutes": 480, "dayMinutes": 720, "monthMinutes": 240, "dayLimit": 720,
                              "monthLimit": 2760, "overDay": False, "overMonth": False}
    refused(conn, person, at(day, 17), at(day, 21, 5), "超過單日 12 小時上限，不能事前申請。")
    past = today() - 2 * DAY
    ward.day_shift(person, past)
    over = quote(conn, person, at(past, 17), at(past, 21, 5))
    assert (over["problem"], over["usage"]["dayMinutes"], over["usage"]["overDay"]) == (None, 725, True)
    assert submit(conn, person, at(past, 17), at(past, 21, 5))["caseId"]

    half = org.other
    ward.day_shift(half, day)
    taken(conn, half, at(day, 13), at(day, 17))
    assert quote(conn, half, at(day, 17), at(day + DAY, 1))["usage"]["dayMinutes"] == 720
    refused(conn, half, at(day, 17), at(day + DAY, 1, 5), "超過單日 12 小時上限，不能事前申請。")


def test_limits_of_the_month(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() + 2 * DAY
    ward.day_shift(person, day)
    others = [found for found in (day.replace(day=1) + offset * DAY for offset in range(28)) if abs(found - day) > DAY]
    for other, hours in zip(others[::2], (12, 12, 12, 6)):
        overtime(conn, person, at(other, 6), at(other, 6 + hours), status="submitted", work_date=other)
    assert quote(conn, person, at(day, 17), at(day, 21))["usage"]["monthMinutes"] == 2760
    overtime(conn, person, at(others[1], 23), at(others[1], 23, 5), status="submitted", work_date=others[1])
    refused(conn, person, at(day, 17), at(day, 21), "超過每月 46 小時上限，不能事前申請。")
    # Neither a case that was turned down nor the month before counts.
    overtime(conn, person, at(others[3], 6), at(others[3], 18), status="rejected", work_date=others[3])
    assert usage(conn, person, day)["monthMinutes"] == 2525


def test_matched_overtime_counts_as_matched(org):
    conn, ward, person = org.conn, org.ward, org.staff
    for offset, punches in ((0, [(7, 55), (18, 47)]), (1, [(7, 55)])):
        ward.day_shift(person, PAST + offset * DAY)
        for hour, minute in punches:
            ward.punch(person, at(PAST + offset * DAY, hour, minute))
        overtime(conn, person, at(PAST + offset * DAY, 17), at(PAST + offset * DAY, 19))
    assert (usage(conn, person, PAST)["dayMinutes"], usage(conn, person, PAST + DAY)["dayMinutes"]) == (587, 480)
    assert usage(conn, person, PAST)["monthMinutes"] == 107
    # Still being approved, or without an account to match with, it counts as asked for.
    overtime(conn, person, at(PAST + 3 * DAY, 9), at(PAST + 3 * DAY, 10), status="submitted")
    assert usage(conn, person, PAST)["monthMinutes"] == 167
    unknown = ward.person(account=False)
    overtime(conn, unknown, at(PAST, 9), at(PAST, 10))
    assert usage(conn, unknown, PAST)["monthMinutes"] == 60


def test_crossing_midnight_and_month(org):
    conn, ward, person = org.conn, org.ward, org.staff
    first = next_month(today())
    last = first - DAY
    if last == today():
        first = next_month(today(), 2)
        last = first - DAY
    ward.day_shift(person, last)
    asked = quote(conn, person, at(last, 22), at(first, 2))
    assert (asked["workDate"], asked["minutes"], asked["problem"]) == (last.isoformat(), 240, None)
    case = submit(conn, person, at(last, 22), at(first, 2))["caseId"]
    assert case in [item["caseId"] for item in listing(conn, person, last)["applications"]]
    refused(conn, person, at(first, 9), at(first, 10), f"{first.month} 月班表尚未生效，不能申請加班。")


def returned(conn, person, starts, ends, days_ago=0):
    case = overtime(conn, person, starts, ends, status="returned")
    conn.execute("UPDATE hr.approval_case SET submitted_at = submitted_at - interval '40 days', "
                 "closed_at = now() - %s * interval '1 day' WHERE case_id = %s", (days_ago, case))
    return str(case)


def test_resubmit(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 12 * DAY
    ward.day_shift(person, day)
    ward.day_shift(person, day + DAY)
    case = returned(conn, person, at(day, 17), at(day, 19), days_ago=10)
    refused(conn, person, at(day + DAY, 17), at(day + DAY, 19), "重新送出時不能更改加班日期。", previousCaseId=case)
    assert ask(conn, person, "overtimeCase", caseId=case)["canResubmit"] is True
    again = submit(conn, person, at(day, 17), at(day, 18), compensation="pay", previousCaseId=case)["caseId"]
    seen = ask(conn, person, "overtimeCase", caseId=again)
    assert (seen["previousCaseId"], seen["overtime"]["minutes"], seen["overtime"]["compensation"]) == (case, 60, "pay")
    ask(conn, person, "overtimeWithdraw", caseId=again)
    refused(conn, person, at(day, 17), at(day, 19), "找不到可重新送出的退回案件。", previousCaseId=case)

    old = returned(conn, person, at(day, 19), at(day, 20), days_ago=31)
    refused(conn, person, at(day, 19), at(day, 20), "找不到可重新送出的退回案件。", previousCaseId=old)
    assert ask(conn, person, "overtimeCase", caseId=old)["canResubmit"] is False
    theirs = returned(conn, org.other, at(day, 17), at(day, 19))
    refused(conn, person, at(day, 17), at(day, 19), "找不到可重新送出的退回案件。", previousCaseId=theirs)


def test_parallel_submissions(isolated_db):
    conn = isolated_db
    day = today() + 3 * DAY
    unit = department(conn, None)
    person = employee(conn, unit)
    version = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, status, updated_by_employee_id, effective_at)
        VALUES (%s, %s, 'effective', %s, now()) RETURNING version_id
    """, (unit, day.replace(day=1), person)).fetchone()[0]
    conn.execute("INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'off')",
                 (version, person, day))
    login = sign_in(conn, person)
    conn.commit()

    barrier = Barrier(2, timeout=10)

    def run(hour):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = worker.execute("SELECT hr.my_overtime_requests(%s, %s)", (login, Jsonb({
                "action": "overtimeSubmit", "startsAt": stamp(at(day, hour)), "endsAt": stamp(at(day, hour + 3)),
                "compensation": "pay", "reason": "同時送出"}))).fetchone()[0]
            worker.commit()
            return result

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            sent = list(pool.map(run, (9, 10)))
        assert sorted("caseId" in result for result in sent) == [False, True]
        assert {"status": 422, "error": "加班時間與另一件加班重疊。"} in sent
    finally:
        conn.rollback()
        with conn.transaction():
            cases = "SELECT case_id FROM hr.approval_case WHERE employee_id = %s"
            for table in ("overtime_request", "approval_case_event", "approval_case_step", "approval_case"):
                conn.execute(f"DELETE FROM hr.{table} WHERE case_id IN ({cases})", (person,))
            conn.execute("DELETE FROM hr.roster_day WHERE version_id = %s", (version,))
            conn.execute("DELETE FROM hr.roster_version WHERE version_id = %s", (version,))
            conn.execute("""
                DELETE FROM hr.line_login_session WHERE binding_id IN (
                  SELECT binding_id FROM hr.employee_line_binding WHERE employee_id = %s)
            """, (person,))
            conn.execute("DELETE FROM hr.line_binding_event WHERE employee_id = %s", (person,))
            conn.execute("DELETE FROM hr.employee_line_binding WHERE employee_id = %s", (person,))
            conn.execute("DELETE FROM hr.employee_change_event WHERE employee_id = %s", (person,))
            conn.execute("DELETE FROM hr.employee WHERE employee_id = %s", (person,))
            conn.execute("DELETE FROM hr.department WHERE department_id = %s", (unit,))


def test_exempt_and_no_account(org):
    conn, ward = org.conn, org.ward
    exempt = ward.person(attendance_required=False, attendance_exception_reason="合成免打卡")
    unknown = ward.person(account=False)
    for person in (exempt, unknown):
        for offset in (-1, 1):
            ward.day_shift(person, today() + offset * DAY)
    tomorrow, yesterday = today() + DAY, today() - DAY
    refused(conn, exempt, at(tomorrow, 17), at(tomorrow, 19), "免打卡人員請在加班結束後申請。")
    assert submit(conn, exempt, at(yesterday, 17), at(yesterday, 19))["caseId"]
    assert submit(conn, unknown, at(tomorrow, 17), at(tomorrow, 19))["caseId"]
    seen, other = (listing(conn, person, today()) for person in (exempt, unknown))
    assert (seen["exempt"], seen["hasAccount"], other["exempt"], other["hasAccount"]) == (True, True, False, False)
    assert max(day["date"] for day in seen["days"]) <= today().isoformat()


def test_the_month_is_listed(org):
    conn, ward, person = org.conn, org.ward, org.staff
    yesterday, tomorrow = today() - DAY, today() + DAY
    for day in (yesterday, tomorrow):
        ward.day_shift(person, day)
    for hour, minute in ((7, 55), (18, 47)):
        ward.punch(person, at(yesterday, hour, minute))
    done = overtime(conn, person, at(yesterday, 17), at(yesterday, 19))
    waiting = submit(conn, person, at(tomorrow, 17), at(tomorrow, 18), compensation="pay")["caseId"]
    found = listing(conn, person, today())
    assert (found["month"], found["today"], found["hasAccount"], found["exempt"]) == (
        today().strftime("%Y-%m"), today().isoformat(), True, False)
    assert (found["firstMonth"], found["lastMonth"]) == (
        today().replace(year=today().year - 1).strftime("%Y-%m"), next_month(today()).strftime("%Y-%m"))
    items = {item["caseId"]: item for month in {yesterday.replace(day=1), tomorrow.replace(day=1)}
             for item in listing(conn, person, month)["applications"]}
    assert items[str(done)]["result"]["minutes"] == 107 and items[str(done)]["assignee"] is None
    assert (items[waiting]["status"], items[waiting]["assignee"], items[waiting]["late"], items[waiting]["result"]) == (
        "submitted", org.name(org.head), False, None)
    assert (items[waiting]["workDate"], when(items[waiting]["startsAt"]), items[waiting]["minutes"],
            items[waiting]["compensation"]) == (tomorrow.isoformat(), at(tomorrow, 17), 60, "pay")
    assert "reason" not in items[waiting]
    if yesterday.month == tomorrow.month:
        assert found["applications"][0]["caseId"] == waiting
        assert found["summary"] == {"countedMinutes": 107, "compMinutes": 107, "payMinutes": 0, "limitMinutes": 167,
                                    "monthLimit": 2760}
    days = {day["date"]: day for day in found["days"]}
    assert min(days) >= (today() - 7 * DAY).isoformat()
    assert days[tomorrow.isoformat()]["kind"] == "work" and len(days[tomorrow.isoformat()]["segments"]) == 2
    assert ask(conn, person, "overtimes", month=(today() + timedelta(days=70)).strftime("%Y-%m")) == {
        "status": 422, "error": "只能查看近一年到下個月的加班。"}
    assert ask(conn, person, "overtimes", month="2026-13") == {"status": 422, "error": "請檢查加班月份。"}


def test_detail_previews_the_result(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 2 * DAY
    ward.day_shift(person, day)
    for hour, minute in ((7, 55), (18, 47)):
        ward.punch(person, at(day, hour, minute))
    case = submit(conn, person, at(day, 17), at(day, 19))["caseId"]
    seen = ask(conn, org.head, "overtimeCase", caseId=case)
    asked = seen["overtime"]
    assert (seen["type"], seen["canReview"], asked["result"]["state"], asked["result"]["minutes"]) == (
        "overtime", True, "counted", 107)
    assert [when(punch["at"]) for punch in asked["punches"]] == [at(day, 7, 55), at(day, 18, 47)]
    assert (asked["workDate"], asked["shift"]["kind"], asked["minutes"], asked["reason"], asked["late"]) == (
        day.isoformat(), "work", 120, "月底盤點", True)
    assert asked["usage"]["dayMinutes"] == 600 and asked["monthScheduledMinutes"] >= 480
    assert listing(conn, person, day)["summary"]["countedMinutes"] == 0

    missing = {"status": 404, "error": "找不到這件加班申請。"}
    assert ask(conn, org.other, "overtimeCase", caseId=case) == missing
    assert ask(conn, org.executive, "overtimeCase", caseId=case) == missing
    assert ask(conn, org.other, "overtimeWithdraw", caseId=case) == missing
    review(conn, org.head, int(case), "approve", 1)
    review(conn, org.chief, int(case), "approve", 2, hospital_action="approve")
    assert ask(conn, org.executive, "overtimeCase", caseId=case)["canReview"] is True
    assert listing(conn, person, day)["summary"]["countedMinutes"] == 0
    review(conn, org.executive, int(case), "approve", 3)
    assert listing(conn, person, day)["summary"]["countedMinutes"] == 107

    # Nothing to match before it is over, and no totals once the case has ended otherwise.
    ahead = today() + DAY
    ward.day_shift(person, ahead)
    later = submit(conn, person, at(ahead, 17), at(ahead, 19))["caseId"]
    assert ask(conn, org.head, "overtimeCase", caseId=later)["overtime"]["result"] is None
    review(conn, org.head, int(later), "reject", 1, "改日再辦")
    assert ask(conn, person, "overtimeCase", caseId=later)["overtime"]["usage"] is None


def card(conn, case):
    return conn.execute("SELECT hr.overtime_card(%s)", (int(case),)).fetchone()[0]


def test_card(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 2 * DAY
    ward.day_shift(person, day)
    case = submit(conn, person, at(day, 17), at(day, 21, 5))["caseId"]
    found = card(conn, case)
    assert set(found) == {"caseId", "applicant", "employeeNo", "unit", "workDate", "startsAt", "endsAt", "minutes",
                          "compensation", "late", "overDay", "overMonth", "submittedAt", "closedAt", "status", "blockReason"}
    assert (found["applicant"], found["workDate"], found["minutes"], found["late"], found["overDay"],
            found["overMonth"]) == (org.name(person), day.isoformat(), 245, True, True, False)


def test_route_matches_corrections(org):
    conn = org.conn
    for person in (org.staff, org.head, org.executive):
        assert ask(conn, person, "overtimeRoute") == correction(conn, person, "correctionRoute")
    day = today() + 2 * DAY
    org.ward.day_shift(org.staff, day)
    case = submit(conn, org.staff, at(day, 17), at(day, 18))["caseId"]
    assert steps(conn, int(case)) == [
        (1, org.head, "approve", "waiting"), (2, org.chief, "approve", "waiting"), (3, org.executive, "decide", "waiting")]


def test_my_overtime_requests_follows_the_sign_in(org):
    conn, person = org.conn, org.staff

    def mine(login, **fields):
        return conn.execute("SELECT hr.my_overtime_requests(%s, %s)", (login, Jsonb(fields))).fetchone()[0]

    assert mine(token_hash(), action="overtimeRoute") == {"status": 401, "error": "請重新登入。"}
    login = sign_in(conn, person)
    assert mine(login, action="overtimeRoute") == ask(conn, person, "overtimeRoute")
    day = today() + 2 * DAY
    org.ward.day_shift(person, day)
    fields = {"startsAt": stamp(at(day, 17)), "endsAt": stamp(at(day, 18)), "compensation": "pay", "reason": "支援"}
    first = mine(login, action="overtimeSubmit", **fields)["caseId"]
    assert mine(login, action="overtimeWithdraw", caseId=first) == {"caseId": first, "effective": False}
    assert mine(login, action="overtimeSubmit", **fields)["caseId"] != first


def approve(conn, org, case):
    assert decide(conn, org.head, case, "approve", 1)["effective"] is False
    assert decide(conn, org.chief, case, "approve", 2, hospital_action="notify") == {"caseId": case, "effective": True}


def fixes(conn, actor, day):
    return correction(conn, actor, "corrections", month=day.strftime("%Y-%m"))


def fix(conn, actor, case, **fields):
    """A 補打卡 for an overtime case, with inAt and outAt as moments."""
    fields = {key: stamp(value) if key in ("inAt", "outAt") else value for key, value in fields.items()}
    return correction(conn, actor, "correctionSubmit", overtimeCaseId=str(case), **{"reason": "忘記打卡", **fields})


def day_off(org, *punches, person=None, hours=(9, 12), day=None):
    """Approved overtime on a day off two days ago, with punches as (hour, minute)."""
    person, day = person or org.staff, day or today() - 2 * DAY
    for hour, minute in punches:
        org.ward.punch(person, at(day, hour, minute))
    return day, overtime(org.conn, person, at(day, hours[0]), at(day, hours[1]))


def test_correct_a_missing_end(org):
    conn, person = org.conn, org.staff
    day, case = day_off(org, (8, 50))
    listed = fixes(conn, person, day)["overtime"]
    assert [(item["caseId"], item["date"], when(item["startsAt"]), when(item["endsAt"]), item["result"]["state"],
             item["result"]["apply"]) for item in listed] == [
        (str(case), day.isoformat(), at(day, 9), at(day, 12), "missing", ["out"])]
    sent = fix(conn, person, case, outAt=at(day, 12, 5), reason=" 忘了 ")["caseId"]
    waiting = fixes(conn, person, day)
    assert waiting["overtime"][0]["result"]["pending"] == {"out": sent}
    assert [(item["caseId"], item["overtimeCaseId"], item["date"], item["status"], item["assignee"], item["inAt"],
             when(item["outAt"])) for item in waiting["overtimeApplications"]] == [
        (sent, str(case), day.isoformat(), "submitted", org.name(org.head), None, at(day, 12, 5))]

    seen = correction(conn, person, "correctionCase", caseId=sent)
    asked = seen["correction"]
    assert (seen["type"], seen["canWithdraw"], asked["date"], asked["overtime"]["caseId"], asked["overtime"]["minutes"],
            asked["result"]["state"], asked["reason"]) == (
        "overtime_correction", True, day.isoformat(), str(case), 180, "missing", "忘了")
    assert [when(punch["at"]) for punch in asked["punches"]] == [at(day, 8, 50)]
    approve(conn, org, sent)
    assert result_of(conn, person, case)["minutes"] == 180
    assert fixes(conn, person, day)["overtime"] == []
    # What the case was sent with stays as it was.
    assert correction(conn, org.head, "correctionCase", caseId=sent)["correction"]["result"]["state"] == "missing"


def test_leaving_early_can_be_corrected(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 2 * DAY
    ward.day_shift(person, day)
    for hour, minute in ((7, 55), (18, 47)):
        ward.punch(person, at(day, hour, minute))
    case = overtime(conn, person, at(day, 17), at(day, 19))
    assert [item["result"]["apply"] for item in fixes(conn, person, day)["overtime"]] == [["out"]]
    approve(conn, org, fix(conn, person, case, outAt=at(day, 19))["caseId"])
    assert result_of(conn, person, case)["minutes"] == 120


def test_correction_refuses(org):
    conn, person = org.conn, org.staff
    day, case = day_off(org)

    def no(message, status=422, target=case, actor=person, **fields):
        assert fix(conn, actor, target, **fields) == {"status": status, "error": message}

    good = {"outAt": at(day, 12)}
    no("請選擇要補打卡的上班或下班。")
    for reason in ("", "　", "忘" * 201):
        no("請填寫原因，最多 200 字。", **good, reason=reason)
    no("上班時間要在加班開始前 2 小時到加班結束之間。", inAt=at(day, 6, 59))
    no("上班時間要在加班開始前 2 小時到加班結束之間。", inAt=at(day, 12))
    no("下班時間要在加班開始後到加班結束後 4 小時之間。", outAt=at(day, 16, 1))
    no("下班時間要在加班開始後到加班結束後 4 小時之間。", outAt=at(day, 9))
    no("上班時間要早於下班時間。", inAt=at(day, 11), outAt=at(day, 10))
    no("找不到這件加班申請。", 404, actor=org.other, **good)
    no("找不到這件加班申請。", 404, target=999999999, **good)
    no("找不到可重新送出的退回案件。", previousCaseId="12345", **good)
    assert correction(conn, person, "correctionSubmit", overtimeCaseId="x", outAt=stamp(at(day, 12)), reason="忘了") == {
        "status": 404, "error": "找不到這件加班申請。"}
    assert correction(conn, person, "correctionSubmit", overtimeCaseId=str(case), outAt="12:00", reason="忘了") == {
        "status": 422, "error": "請檢查補打卡時間。"}

    waiting = overtime(conn, person, at(day, 14), at(day, 15), status="submitted")
    no("加班核准後才能補打卡。", target=waiting, outAt=at(day, 15))
    now = five(minute_now())
    just = overtime(conn, org.other, now - timedelta(hours=1), now - timedelta(minutes=5))
    no("加班完成打卡比對後才能補打卡。", actor=org.other, target=just, outAt=now - timedelta(minutes=5))
    late = overtime(conn, org.head, now - timedelta(hours=3), now - timedelta(hours=1))
    no("補打卡時間不能晚於現在。", actor=org.head, target=late, outAt=now + timedelta(minutes=10))
    unknown = org.ward.person(account=False)
    no("未設定打卡帳號，無法認列加班。", actor=unknown, target=overtime(conn, unknown, at(day, 9), at(day, 12)), **good)
    old = overtime(conn, person, at(PAST, 9), at(PAST, 12))
    no("只能申請本月與上個月的補打卡。", target=old, outAt=at(PAST, 12))

    assert fix(conn, person, case, **good)["caseId"]
    no("這一端已有簽核中的申請。", 409, **good)
    other = fix(conn, person, case, inAt=at(day, 9))["caseId"]
    approve(conn, org, other)
    no("這一端已核准補打卡，不能再申請。", inAt=at(day, 9))
    fine_day, fine = day_off(org, (8, 50), (12, 5), person=org.chief)
    no("這一端沒有需要補打卡的問題。", actor=org.chief, target=fine, outAt=at(fine_day, 12))


def test_correction_leaves_attendance_alone(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 2 * DAY
    ward.day_shift(person, day)
    ward.punch(person, at(day, 7, 55))
    case = overtime(conn, person, at(day, 17), at(day, 19))
    before = attendance(conn, person, day - DAY, day + DAY)
    approve(conn, org, fix(conn, person, case, outAt=at(day, 19))["caseId"])
    assert result_of(conn, person, case)["minutes"] == 120
    assert attendance(conn, person, day - DAY, day + DAY) == before


def approvals(conn, actor, kind):
    return conn.execute("SELECT hr.approval_case_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": "approvalInbox", "type": kind}))).fetchone()[0]


def approval_case(conn, actor, case):
    return conn.execute("SELECT hr.approval_case_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": "approvalCase", "caseId": case}))).fetchone()[0]


def test_overtime_inbox(org):
    conn, ward, person = org.conn, org.ward, org.staff
    ahead = today() + 2 * DAY
    ward.day_shift(person, ahead)
    asked = submit(conn, person, at(ahead, 17), at(ahead, 19))["caseId"]
    day, done = day_off(org, (8, 50))
    fixed = fix(conn, person, done, outAt=at(day, 12))["caseId"]
    ward.day_shift(person, day - DAY)
    shift = correction(conn, person, "correctionSubmit", date=(day - DAY).isoformat(),
                       inAt=stamp(at(day - DAY, 7, 58)), reason="忘了")["caseId"]

    assert ids(approvals(conn, org.head, "overtime")["waiting"]) == [asked]
    listed = approvals(conn, org.head, "punch_correction")["waiting"]
    assert ids(listed) == [fixed, shift]
    assert set(listed[0]) == {"caseId", "applicant", "employeeNo", "unit", "date", "overtime", "inAt", "outAt",
                              "submittedAt", "closedAt", "status", "blockReason"}
    assert (listed[0]["date"], when(listed[0]["overtime"]["startsAt"]), when(listed[0]["overtime"]["endsAt"]),
            when(listed[0]["outAt"])) == (day.isoformat(), at(day, 9), at(day, 12), at(day, 12))
    assert "overtime" not in listed[1]
    assert approvals(conn, org.chief, "overtime")["waiting"] == []

    assert approval_case(conn, org.head, asked)["overtime"]["reason"] == "月底盤點"
    assert approval_case(conn, org.head, fixed)["correction"]["overtime"]["caseId"] == str(done)
    assert approval_case(conn, org.other, asked) == {"status": 404, "error": "找不到這件加班申請。"}
    assert approval_case(conn, org.other, fixed) == {"status": 404, "error": "找不到這件補打卡申請。"}
    for case, kind in ((asked, "overtime"), (fixed, "punch_correction")):
        decide(conn, org.head, case, "approve", 1)
        mine = approvals(conn, org.head, kind)
        assert case not in ids(mine["waiting"]) and case in ids(mine["recent"])
        assert decide(conn, org.chief, case, "approve", 2) == {"status": 422, "error": "請選擇院級知會或簽核。"}
        decide(conn, org.chief, case, "approve", 2, hospital_action="notify")
        assert ids(approvals(conn, org.executive, kind)["notices"]) == [case]


def test_return_reject_withdraw(org):
    conn, person = org.conn, org.staff
    day, done = day_off(org)
    ahead = today() + 2 * DAY
    org.ward.day_shift(person, ahead)

    def send(kind, **fields):
        if kind == "overtime":
            return submit(conn, person, at(ahead, 17), at(ahead, 19), **fields)
        return fix(conn, person, done, inAt=at(day, 9), outAt=at(day, 12), **fields)

    for kind, action in (("overtime", ask), ("correction", correction)):
        first = send(kind)["caseId"]
        assert action(conn, person, f"{kind}Withdraw", caseId=first) == {"caseId": first, "effective": False}
        assert action(conn, org.other, f"{kind}Withdraw", caseId=first)["status"] == 404
        second = send(kind)["caseId"]
        assert decide(conn, org.head, second, "return", 1)["status"] == 422
        assert decide(conn, org.head, second, "return", 1, reason="請補充")["effective"] is False
        third = send(kind, previousCaseId=second)["caseId"]
        assert action(conn, person, f"{kind}Case", caseId=third)["previousCaseId"] == second
        decide(conn, org.head, third, "reject", 1, reason="不需要")
        assert send(kind)["caseId"]
        assert [event["action"] for event in action(conn, person, f"{kind}Case", caseId=third)["events"]] == [
            "submit", "reject"]
    # Turned down and withdrawn corrections change nothing.
    assert result_of(conn, person, done)["minutes"] == 0


def month_of(conn, person, day):
    return conn.execute("SELECT hr.attendance_month(%s, %s)", (person, day.replace(day=1))).fetchone()[0]


def test_attendance_month_lists_overtime(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() - 2 * DAY
    ward.day_shift(person, day)
    for hour, minute in ((7, 55), (18, 47)):
        ward.punch(person, at(day, hour, minute))
    before = month_of(conn, person, day)
    assert (before["overtime"], before["overtimeFrom"]) == ([], (today() - timedelta(days=365)).isoformat())
    done = overtime(conn, person, at(day, 17), at(day, 19))
    waiting = submit(conn, person, at(day, 6), at(day, 7), compensation="pay")["caseId"]
    overtime(conn, person, at(day, 20), at(day, 21), status="rejected")
    seen = month_of(conn, person, day)
    first, second = seen["overtime"]
    assert (first["caseId"], first["status"], first["date"], when(first["startsAt"]), when(first["endsAt"]),
            first["minutes"], first["compensation"], first["result"]) == (
        waiting, "submitted", day.isoformat(), at(day, 6), at(day, 7), 60, "pay", None)
    assert (second["caseId"], second["status"], second["result"]["minutes"]) == (str(done), "approved", 107)
    assert set(first) == {"caseId", "status", "date", "startsAt", "endsAt", "minutes", "compensation", "result"}
    # Nothing else about the month changes.
    assert {**seen, "overtime": []} == before
    shown = conn.execute("SELECT hr.unit_attendance(%s, %s)", (org.head, Jsonb(
        {"view": "person", "employeeId": person, "month": day.strftime("%Y-%m")}))).fetchone()[0]
    assert shown["attendance"]["overtime"] == seen["overtime"]


def attention(conn, person, card):
    listed = conn.execute("SELECT hr.home_attention_items(%s, NULL, NULL, %s)", (person, card)).fetchone()[0][card]
    counts = conn.execute("SELECT hr.home_attention_counts(%s, NULL, NULL)", (person,)).fetchone()[0]
    assert counts[card] == len(listed)
    return listed


def test_attention_for_returned_overtime(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() + 2 * DAY
    ward.day_shift(person, day)
    sent = submit(conn, person, at(day, 17), at(day, 19))["caseId"]
    assert attention(conn, person, "overtime") == []
    review(conn, org.head, int(sent), "return", 1, "請補充內容")
    [item] = attention(conn, person, "overtime")
    assert (item["caseId"], when(item["startsAt"]), when(item["endsAt"]), item["minutes"], item["compensation"],
            item["reason"]) == (sent, at(day, 17), at(day, 19), 120, "comp_leave", "請補充內容")
    login = sign_in(conn, person)
    assert conn.execute("SELECT hr.my_attention_items(%s, NULL, 'overtime')", (login,)).fetchone()[0] == {"items": [item]}
    again = submit(conn, person, at(day, 17), at(day, 18), previousCaseId=sent)["caseId"]
    assert attention(conn, person, "overtime") == []
    review(conn, org.head, int(again), "return", 1, "再補充")
    assert [item["caseId"] for item in attention(conn, person, "overtime")] == [again]
    # Asked for anew instead of sent again: nothing is left to do about the returned one.
    submit(conn, person, at(day, 17), at(day, 18))
    assert attention(conn, person, "overtime") == []
    returned(conn, org.other, at(day, 17), at(day, 19), days_ago=31)
    assert attention(conn, org.other, "overtime") == []


def test_attention_for_overtime_without_a_punch(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day, case = day_off(org, (8, 50))
    [item] = attention(conn, person, "corrections")
    assert (item["date"], when(item["overtime"]["startsAt"]), when(item["overtime"]["endsAt"]), item["missing"],
            item["caseId"], item["reason"]) == (day.isoformat(), at(day, 9), at(day, 12), ["out"], None, None)
    assert "shift" not in item
    sent = fix(conn, person, case, outAt=at(day, 12))["caseId"]
    assert attention(conn, person, "corrections") == []
    review(conn, org.head, int(sent), "return", 1, "請附說明")
    [item] = attention(conn, person, "corrections")
    assert (item["missing"], item["caseId"], item["reason"]) == (["out"], sent, "請附說明")
    fix(conn, person, case, outAt=at(day, 12), previousCaseId=sent)
    assert attention(conn, person, "corrections") == []

    # Leaving early is no missing punch, but a returned correction of it still waits; shifts and overtime go by date.
    other, early = org.other, day - DAY
    _, left = day_off(org, (8, 50), (11, 30), person=other, day=early)
    assert attention(conn, other, "corrections") == []
    sent = fix(conn, other, left, outAt=at(early, 12))["caseId"]
    review(conn, org.head, int(sent), "return", 1, "請附說明")
    ward.day_shift(other, day)
    ward.punch(other, at(day, 7, 55))
    assert [(item["date"], "overtime" in item, item["missing"], item["caseId"])
            for item in attention(conn, other, "corrections")] == [
        (day.isoformat(), False, ["out"], None), (early.isoformat(), True, [], sent)]


def test_emails(org):
    conn, ward, person = org.conn, org.ward, org.staff
    ahead = today() + 2 * DAY
    ward.day_shift(person, ahead)
    asked = submit(conn, person, at(ahead, 17), at(ahead, 21), compensation="pay")["caseId"]
    day, done = day_off(org)
    fixed = fix(conn, person, done, inAt=at(day, 9), outAt=at(day, 12))["caseId"]
    managers = org.head, org.chief, org.executive
    found = {kind: (key, recipient, item) for key, recipient, kind, _, item in due(conn, *managers)}
    assert set(found) == {"overtime", "overtime_correction"}
    key, recipient, item = found["overtime"]
    assert (key, recipient, item["path"], item["applicant"]) == (
        f"case:{asked}:1", org.head, f"/approvals?type=overtime&case={asked}", org.name(person))
    details = item["details"]
    assert (details["workDate"], when(details["startsAt"]), when(details["endsAt"]), details["minutes"],
            details["compensation"], details["late"], details["overDay"]) == (
        ahead.isoformat(), at(ahead, 17), at(ahead, 21), 240, "pay", False, False)
    assert "reason" not in details and "applicant" not in details
    key, recipient, item = found["overtime_correction"]
    assert (key, recipient, item["path"]) == (f"case:{fixed}:1", org.head, f"/approvals?type=corrections&case={fixed}")
    assert set(item["details"]) == {"date", "overtime", "inAt", "outAt"}
    decide(conn, org.head, asked, "approve", 1)
    assert [(key, recipient) for key, recipient, kind, _, _ in due(conn, *managers) if kind == "overtime"] == [
        (f"case:{asked}:2", org.chief)]


def test_identity_switch(org):
    conn, ward, person = org.conn, org.ward, org.staff
    day = today() + 2 * DAY
    ward.day_shift(person, day)
    admin_login = sign_in(conn, make_admin(conn))

    def switch(token, action, login=admin_login, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, NULL, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    token = token_hash()
    key = switch(token, "start", employeeId=person)["switchId"]
    month = day.strftime("%Y-%m")
    fields = {"startsAt": stamp(at(day, 17)), "endsAt": stamp(at(day, 18)), "compensation": "pay", "reason": "支援"}
    assert switch(token, "overtimes", month=month) == listing(conn, person, day)
    assert switch(token, "overtimeRoute") == ask(conn, person, "overtimeRoute")
    assert switch(token, "overtimeQuote", **fields) == quote(conn, person, at(day, 17), at(day, 18))
    assert switch(token, "homeAttentionItems", card="overtime") == {"items": []}
    assert switch(token, "overtimeSubmit", switchId="999999999", **fields)["status"] == 409
    first = switch(token, "overtimeSubmit", switchId=key, **fields)["caseId"]
    assert switch(token, "overtimeWithdraw", switchId=key, caseId=first) == {"caseId": first, "effective": False}
    case = switch(token, "overtimeSubmit", switchId=key, **fields)["caseId"]
    assert switch(token, "overtimeCase", caseId=case)["canWithdraw"] is True
    past, done = day_off(org)
    fixed = switch(token, "correctionSubmit", switchId=key, overtimeCaseId=str(done), outAt=stamp(at(past, 12)),
                   reason="忘了")["caseId"]
    assert switch(token, "correctionCase", caseId=fixed)["type"] == "overtime_correction"

    head_token = token_hash()
    head_key = switch(head_token, "start", employeeId=org.head)["switchId"]
    assert ids(switch(head_token, "approvalInbox", type="overtime")["waiting"]) == [case]
    assert switch(head_token, "approvalReview", switchId=head_key, caseId=case, decision="approve", position=1)[
        "effective"] is False
    assert conn.execute("SELECT switch_id FROM hr.approval_case WHERE case_id = ANY(%s) ORDER BY case_id",
                        ([int(case), int(fixed)],)).fetchall() == [(int(key),), (int(key),)]
    assert conn.execute("SELECT action, switch_id FROM hr.approval_case_event WHERE case_id = %s ORDER BY event_id",
                        (int(case),)).fetchall() == [("submit", int(key)), ("approve", int(head_key))]
    plain = sign_in(conn, org.other)
    assert switch(token_hash(), "overtimeSubmit", login=plain, **fields)["status"] == 403


def test_overtime_objects_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname ~ 'overtime' AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall()
    entry = "my_overtime_requests"
    names = [entry, "overtime_card", "overtime_correction_card", "overtime_correction_detail",
             "overtime_correction_request", "overtime_detail", "overtime_quote", "overtime_request_request",
             "overtime_results", "overtime_start_date", "overtime_usage", "overtime_work_date"]
    assert functions == [(name, name == entry, "hr", ["hr_web_pilot"] if pilot and name == entry else [])
                         for name in names]
    assert conn.execute("""
        SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid IN ('hr.overtime_request'::regclass, 'hr.overtime_correction'::regclass) AND r.rolname = ANY(%s)
        GROUP BY c.relname, c.relrowsecurity, c.relowner ORDER BY c.relname
    """, (list(WEB_ROLES),)).fetchall() == [("overtime_correction", True, "hr", []), ("overtime_request", True, "hr", [])]
