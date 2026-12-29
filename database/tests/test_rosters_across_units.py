"""Someone who changes unit keeps the days the former unit has in force until the new unit plans them: what 全單位排班, 主管簽核 and
班表編輯 are told, what takes whose place, 請假, the balances and what is left behind, with synthetic units in wjcch_db_test."""

from datetime import timedelta

import pytest

from test_employee_maintenance import assign, department, isolated_db
from test_home_attention import next_month
from test_leave_requests import ask
from test_my_attendance import at
from test_punch_corrections import Org
from test_punch_roster_check import check
from test_roster_annual_leave import hours, opened, plan_days, send as send_own
from test_shift_swaps import approve_route, draft_days, leave, swap_submit
from test_unit_roster_sheet import (
    approve, cell, codes, in_force, messages, off, person_of, reviewed, send, sent, sheet,
)

NIGHT = [(1380, 1920)]


@pytest.fixture
def moved(isolated_db):
    """Two units under one head. The first has days 5 to 9 of next month in force for someone who then moves to the second."""
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    days = [month + timedelta(days=place) for place in range(31)]
    opened(conn, org.staff, 2)
    old, new = org.unit, department(conn, org.top, "team")
    assign(conn, new, org.head)
    approve(conn, org, sent(conn, org, month, *(cell(org.staff, day, "A") for day in days[4:7]), off(org.staff, days[7]),
                            off(org.staff, days[8], "AL"), cell(org.other, days[4], "A")))
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (new, org.staff))
    org.unit = new
    return conn, org, month, days, old, new


def elsewhere(found):
    return {int(day["date"][-2:]): day["code"] for day in found["elsewhere"]}


def unit_of(conn, person, day):
    return check(conn, "hr.roster_effective_day(%s, %s)", person, day)["departmentId"]


def test_the_new_unit_is_told_the_days_in_force(moved):
    conn, org, month, days, old, new = moved
    found = sheet(conn, org.head, new, month)
    assert (codes(found, org.staff), elsewhere(found)) == ({}, {5: "A", 6: "A", 7: "A", 8: "R", 9: "AL"})
    name = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (old,)).fetchone()[0]
    assert {day["unit"] for day in found["elsewhere"]} == {name}
    # 特休假 shown there is given back as well, for the page to take off what it shows.
    assert hours(conn, org.staff) == (8, 0, 0, 8)
    assert person_of(found, org.staff)["annualLeave"] == {"set": True, "openMinutes": 960}
    review = reviewed(conn, org.head, new, month)
    assert elsewhere(review) == elsewhere(found)
    assert person_of(review, org.staff)["annualLeave"]["openMinutes"] == 960
    # The former unit has the person no longer, and nobody else is told anything new.
    assert sheet(conn, org.head, old, month)["elsewhere"] == []
    own = draft_days(conn, new, month, [org.staff])
    assert {(day.day, row["code"], row["effective"], row["unit"]) for (_, day), row in own.items()} == {
        (5, "A", True, name), (6, "A", True, name), (7, "A", True, name), (8, "R", True, name), (9, "AL", True, name)}


def test_the_new_day_takes_the_place_of_the_old_for_good(moved):
    conn, org, month, days, old, new = moved
    case = sent(conn, org, month, cell(org.staff, days[4], "D"), off(org.staff, days[5]))
    # Until it is approved the former unit's stays in force.
    assert (in_force(conn, org.staff, days[4]), unit_of(conn, org.staff, days[4])) == ("A", old)
    approve(conn, org, case)
    assert [in_force(conn, org.staff, day) for day in days[4:9]] == ["D", "R", "A", "R", "AL"]
    assert unit_of(conn, org.staff, days[5]) == new
    found = sheet(conn, org.head, new, month)
    assert codes(found, org.staff) == {5: "D", 6: "R"}
    assert {day.day: (row["code"], "unit" in row) for (_, day), row in draft_days(conn, new, month, [org.staff]).items()} == {
        5: ("D", False), 6: ("R", False), 7: ("A", True), 8: ("R", True), 9: ("AL", True)}

    org.unit = old
    approve(conn, org, sent(conn, org, month, cell(org.other, days[9], "A")))
    assert [in_force(conn, org.staff, day) for day in days[4:9]] == ["D", "R", "A", "R", "AL"]
    assert unit_of(conn, org.staff, days[4]) == new and unit_of(conn, org.staff, days[6]) == old


def test_a_day_taken_off_again_shows_the_former_units(moved):
    conn, org, month, days, old, new = moved
    approve(conn, org, sent(conn, org, month, cell(org.staff, days[4], "D"), cell(org.staff, days[20], "D")))
    assert elsewhere(sheet(conn, org.head, new, month))[5] == "A"
    approve(conn, org, sent(conn, org, month, cell(org.staff, days[4])))
    assert (in_force(conn, org.staff, days[4]), unit_of(conn, org.staff, days[4])) == ("A", old)


def test_what_still_overlaps(moved):
    conn, org, month, days, old, new = moved
    # The night before a day the former unit still has.
    night = cell(org.staff, days[3], "N", times=NIGHT)
    approve(conn, org, sent(conn, org, month, night))
    long = cell(org.staff, days[3], "N", times=[(1380, 2000)])
    assert messages(send(conn, org.head, new, month, long)) == [(org.staff, days[3].isoformat(), "overlap")]
    # With that day planned anew they no longer meet.
    approve(conn, org, sent(conn, org, month, long, off(org.staff, days[4])))
    assert in_force(conn, org.staff, days[4]) == "R"


def test_someone_who_plans_their_own_days(moved):
    conn, org, month, days, old, new = moved
    # 特休假 taken off the former unit's day counts as back when sent: two days are open, though one still is in force there.
    opened(conn, org.staff, 3)
    assert "revision" in plan_days(conn, org.staff, new, org.staff, month, [days[8]], code="R")
    assert "revision" in plan_days(conn, org.staff, new, org.staff, month, [days[10], days[11]])
    opened(conn, org.staff, 2)
    assert "submissionId" in send_own(conn, org, org.staff, month)
    found = sheet(conn, org.head, new, month)
    assert codes(found, org.staff) == {9: "R", 11: "AL", 12: "AL"}
    assert person_of(found, org.staff)["annualLeave"]["openMinutes"] == 960
    approve(conn, org, sent(conn, org, month))
    assert hours(conn, org.staff) == (0, 0, 0, 0)


def test_annual_leave_replaced_counts_as_back(moved):
    conn, org, month, days, old, new = moved
    three = [off(org.staff, day, "AL") for day in days[10:13]]
    assert messages(send(conn, org.head, new, month, *three, cell(org.staff, days[8], "D"))) == [(org.staff, None, "balance")]
    assert messages(send(conn, org.head, new, month, *three[:2])) == [(org.staff, None, "balance")]
    approve(conn, org, sent(conn, org, month, *three[:2], cell(org.staff, days[8], "D")))
    assert hours(conn, org.staff) == (0, 0, 0, 0)


def test_a_day_asked_off_waits_for_the_request(moved):
    conn, org, month, days, old, new = moved
    ask(conn, org.staff, at(days[4], 8), at(days[4], 17))
    found = sheet(conn, org.head, new, month)
    assert found["leaveDays"] == [{"employeeId": org.staff, "date": days[4].isoformat()}]
    assert messages(send(conn, org.head, new, month, cell(org.staff, days[4], "D"))) == [
        (org.staff, days[4].isoformat(), "leave")]
    # Nor can they send another shift for that day themselves; another day they can.
    assert "revision" in plan_days(conn, org.staff, new, org.staff, month, [days[4]], code="R")
    refused = send_own(conn, org, org.staff, month)
    assert (refused["status"], refused["error"]) == (422, f"{days[4].month} 月 {days[4].day} 日已申請請假，請先銷假再改排。")
    assert "revision" in plan_days(conn, org.staff, new, org.staff, month, [days[4]], code=None)
    # The other days are free, and the same shift again changes nothing.
    approve(conn, org, sent(conn, org, month, cell(org.staff, days[5], "D")))
    assert in_force(conn, org.staff, days[4]) == "A"


def test_what_a_former_unit_left_behind(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    day, later = month + timedelta(days=4), month + timedelta(days=7)
    old, new = org.unit, department(conn, org.top, "team")
    assign(conn, new, org.head)
    # A draft there nobody sent, on the very day.
    revision = conn.execute("""SELECT hr.roster_draft_save(%s, %s, %s, %s, 0, ARRAY[%s::date], 'work', ARRAY[480], ARRAY[960], 'D', NULL, false)""",
                            (org.staff, old, org.staff, month, day)).fetchone()[0]
    assert "revision" in revision
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = ANY(%s)", (new, [org.staff, org.other]))
    org.unit = new
    approve(conn, org, sent(conn, org, month, cell(org.staff, day, "D"), off(org.other, day),
                            off(org.staff, later), cell(org.other, later, "D")))
    assert unit_of(conn, org.staff, day) == new
    case = swap_submit(conn, org.staff, day, org.other, later, reason="家裡有事")
    assert "caseId" in case, case
    leave(conn, org.other, "swapConfirm", caseId=case["caseId"])
    assert approve_route(conn, org, case["caseId"])["effective"] is True
    assert in_force(conn, org.other, day) == "D"


def test_a_swap_in_the_former_unit_brings_nothing_back(moved):
    conn, org, month, days, old, new = moved
    approve(conn, org, sent(conn, org, month, cell(org.staff, days[4], "D")))
    org.unit = old
    approve(conn, org, sent(conn, org, month, off(org.head, days[4]), cell(org.other, days[4], "A"),
                            cell(org.head, days[15], "A"), off(org.other, days[15])))
    case = swap_submit(conn, org.other, days[4], org.head, days[15], reason="家裡有事")
    assert "caseId" in case, case
    leave(conn, org.head, "swapConfirm", caseId=case["caseId"])
    version = "SELECT version_id FROM hr.roster_version WHERE department_id = %s AND month_start = %s AND status = 'effective'"
    before = conn.execute(version, (old, month)).fetchone()[0]
    conn.execute("SELECT hr.roster_case_apply(%s, %s, (SELECT hr.roster_case_changes(%s)))", (int(case["caseId"]), org.head, int(case["caseId"])))
    assert conn.execute(version, (old, month)).fetchone()[0] != before
    assert (in_force(conn, org.head, days[4]), in_force(conn, org.staff, days[4])) == ("A", "D")


def test_the_month_before_counts_wherever_it_was_worked(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    after = (month + timedelta(days=32)).replace(day=1)
    last = [after - timedelta(days=back) for back in (3, 2, 1)]
    new = department(conn, org.top, "team")
    assign(conn, new, org.head)
    approve(conn, org, sent(conn, org, month, *(cell(org.staff, day, "N", times=NIGHT) for day in last)))
    conn.execute("UPDATE hr.employee SET department_id = %s WHERE employee_id = %s", (new, org.staff))
    for found in (sheet(conn, org.head, new, after), reviewed(conn, org.head, new, after)):
        assert [(day["employeeId"], day["date"], "unit" in day) for day in found["before"]] == [
            (org.staff, last[-1].isoformat(), True)]
        assert found["rules"]["worked"] == {str(org.staff): 3}
