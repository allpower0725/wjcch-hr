"""Whom 全單位排班 and 主管簽核 leave out of the daily staffing: people on approved leave for a whole shift (20270108090000), with
synthetic units in wjcch_db_test."""

from datetime import timedelta

from test_employee_maintenance import isolated_db  # noqa: F401
from test_leave_cancellation import cancel
from test_leave_lists import month_end, night, off as unit_view
from test_leave_requests import approve_all, ask, leave
from test_long_leave import approved
from test_my_attendance import at
from test_punch_corrections import Org, decide
from test_shift_swaps import covers, next_month, whole
from test_unit_roster_sheet import off as rest, reviewed, sent, sheet

DAY = timedelta(days=1)


def away(conn, org, day):
    """The same days on the sheet, for the head who sends it, and on the month 主管簽核 shows."""
    month = day.replace(day=1)
    seen = sheet(conn, org.head, org.unit, month)["wholeLeaveDays"]
    assert reviewed(conn, org.head, org.unit, month)["wholeLeaveDays"] == seen
    assert all(set(row) == {"employeeId", "date"} for row in seen)
    return [(row["employeeId"], row["date"]) for row in seen]


def test_approved_leave_for_a_whole_shift_takes_a_person_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first, second, third = next_month(10), next_month(11), next_month(12)
    for day in (first, second, third):
        org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, first, "OFF")
    case = whole(conn, org.staff, first, kind="sick", substitutes=covers((first, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert decide(conn, org.head, case, "approve", 2)["effective"] is False
    # Still being decided.
    assert away(conn, org, first) == []
    decide(conn, org.chief, case, "approve", 3, hospital_action="notify")
    approve_all(conn, org, ask(conn, org.staff, at(second, 8), at(second, 12))["caseId"])
    # Part of a shift does not count; whoever covers the other is at work.
    assert away(conn, org, first) == [(org.staff, str(first))]
    working = {row["employeeId"] for row in sheet(conn, org.head, org.unit, first.replace(day=1))["days"]
               if row["date"] == str(first) and row["kind"] == "work"}
    assert working == {org.staff, org.other}
    # The rest of that shift on another leave: together they take it whole.
    approve_all(conn, org, ask(conn, org.staff, at(second, 13), at(second, 17), kind="sick")["caseId"])
    assert away(conn, org, first) == [(org.staff, str(first)), (org.staff, str(second))]

    back = cancel(conn, org.staff, case)["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=back)
    decide(conn, org.head, back, "approve", 2)
    decide(conn, org.chief, back, "approve", 3, hospital_action="notify")
    assert away(conn, org, first) == [(org.staff, str(second))]


def test_a_night_before_the_month_comes_along(isolated_db):
    conn = isolated_db
    org = Org(conn)
    last = month_end()
    night(org.ward, org.staff, last)
    night(org.ward, org.staff, last - 2 * DAY)
    for day in (last, last - 2 * DAY):
        approve_all(conn, org, ask(conn, org.staff, at(day, 22), at(day, 30))["caseId"])
    assert away(conn, org, last) == [(org.staff, str(last - 2 * DAY)), (org.staff, str(last))]
    # The month after gets the last day alone, whose night staffs its first; the unit's own view keeps its week.
    assert away(conn, org, last + DAY) == [(org.staff, str(last))]
    assert unit_view(conn, org.other, org.unit, last + DAY) == [(org.staff, str(last - 2 * DAY)), (org.staff, str(last))]


def test_long_leave_and_other_units_stay_apart(isolated_db):
    conn = isolated_db
    org, other = Org(conn), Org(conn)
    day = next_month(10)
    for unit in (org, other):
        unit.ward.day_shift(unit.staff, day)
    approve_all(conn, other, whole(conn, other.staff, day)["caseId"])
    approved(conn, org, org.staff, next_month(9), next_month(20))
    assert away(conn, org, day) == []
    assert [row["employeeId"] for row in sheet(conn, org.head, org.unit, day.replace(day=1))["longLeaves"]] == [org.staff]
    assert away(conn, other, day) == [(other.staff, str(day))]


def test_a_case_being_approved_names_them_too(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = next_month(10)
    org.ward.day_shift(org.staff, day)
    approve_all(conn, org, whole(conn, org.staff, day)["caseId"])
    case = sent(conn, org, day.replace(day=1), rest(org.other, next_month(12)))
    seen = reviewed(conn, org.chief, org.unit, day.replace(day=1), case)
    assert seen["wholeLeaveDays"] == [{"employeeId": org.staff, "date": str(day)}]
