"""What the reminders of 全單位排班 and 主管簽核 go by (20270110090000): the unit's own rules or the shifts they are taken from, the days off
the last 自動排班 was to give, and how the month before ended, with synthetic units in wjcch_db_test."""

from datetime import timedelta

from test_auto_roster import RUN, SETTING, keep, read
from test_employee_maintenance import WEB_ROLES, isolated_db  # noqa: F401
from test_home_attention import next_month
from test_leave_requests import approve_all
from test_long_leave import approved
from test_punch_corrections import Org
from test_shift_swaps import whole
from test_unit_roster_sheet import approve, ask_sheet, cell, off, reviewed, sent, sheet

DAY = timedelta(days=1)
NIGHT = [(1440, 1920)]


def after(month):
    return (month + timedelta(days=32)).replace(day=1)


def rules(conn, org, month, case=None):
    """The same for whoever sends the sheet and whoever approves it."""
    seen = sheet(conn, org.head, org.unit, month)["rules"]
    assert reviewed(conn, org.head, org.unit, month)["rules"] == seen
    return seen


def test_a_unit_that_saved_nothing_gets_the_shifts_before(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    approve(conn, org, sent(conn, org, month, cell(org.staff, month, "A"), cell(org.staff, month + DAY, "N", times=NIGHT), off(org.other, month)))
    found = rules(conn, org, after(month))
    assert set(found) == {"setting", "employment", "daysOff", "worked", "history"}
    assert (found["setting"], found["daysOff"]) == (None, None)
    # Days off are left out, and a shift in two parts lasts from its first start to its last end.
    assert found["history"] == [[org.staff, str(month), 480, 1020], [org.staff, str(month + DAY), 1440, 1920]]
    assert [row for row in read(conn, org.head, org.unit, after(month))["employment"]
            if row["employeeId"] == org.staff] == [row for row in found["employment"] if row["employeeId"] == org.staff]
    # The month itself is on the sheet already.
    assert rules(conn, org, month)["history"] == []


def test_a_saved_setting_and_the_last_run_come_along(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    keep(conn, org.head, org.unit, month, 0)
    for days in ({"1": 9}, {"1": 8}):
        assert "runId" in ask_sheet(conn, org.head, "autoRun", org.unit, month, run={**RUN, "daysOff": days})
    found = rules(conn, org, month)
    assert (found["setting"], found["daysOff"], found["history"]) == (SETTING, {"1": 8}, None)
    assert rules(conn, org, after(month))["daysOff"] is None


def test_days_worked_up_to_the_month(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    last = after(month) - DAY
    # Three in a row for one; the other had the last day off.
    approve(conn, org, sent(conn, org, month, *(cell(org.staff, last - n * DAY, "A") for n in (0, 1, 2, 4)),
                            cell(org.other, last - DAY, "A"), off(org.other, last)))
    assert rules(conn, org, after(month))["worked"] == {str(org.staff): 3}
    # Leave of a whole shift breaks it, and so does 長假.
    approve_all(conn, org, whole(conn, org.staff, last - 2 * DAY)["caseId"])
    assert rules(conn, org, after(month))["worked"] == {str(org.staff): 2}
    approved(conn, org, org.staff, last, last)
    assert rules(conn, org, after(month))["worked"] == {}


def test_months_that_are_over_and_other_units(isolated_db):
    conn = isolated_db
    org, other = Org(conn), Org(conn)
    month = next_month()
    keep(conn, other.head, other.unit, month, 0)
    assert rules(conn, org, month)["setting"] is None
    this = (month - DAY).replace(day=1)
    assert rules(conn, org, this) is not None
    assert sheet(conn, org.head, org.unit, (this - DAY).replace(day=1))["rules"] is None


def test_a_case_being_approved_has_them(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    keep(conn, org.head, org.unit, month, 0)
    case = sent(conn, org, month, cell(org.staff, month, "A"))
    assert reviewed(conn, org.chief, org.unit, month, case)["rules"]["setting"] == SETTING


def test_the_web_cannot_ask_for_them_itself(isolated_db):
    conn = isolated_db
    for role in WEB_ROLES:
        if conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
            assert conn.execute("SELECT has_function_privilege(%s, 'hr.roster_sheet_rules(integer, date, integer[])', 'EXECUTE')",
                                (role,)).fetchone() == (False,)
