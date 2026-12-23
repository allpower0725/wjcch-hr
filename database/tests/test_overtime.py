"""Exercise 加班 (overtime): what is counted from the punches, the requests and their limits, the corrections of missing
punches and every place that lists them, with synthetic units in wjcch_db_test."""

from datetime import date, datetime, timedelta

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_employee_maintenance import isolated_db
from test_leave_requests import taken, today
from test_my_attendance import PAST, TAIPEI, Ward, at, judge_breaks_from, minute_now, when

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
