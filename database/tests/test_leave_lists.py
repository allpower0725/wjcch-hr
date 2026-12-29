"""Rosters that show who is off on approved leave, 我的申請 across months, returned requests a newer one replaced, and no 調班
between two people on the same shift (20270107090000), with synthetic units in wjcch_db_test."""

from datetime import timedelta

from test_employee_maintenance import isolated_db  # noqa: F401
from test_home_attention import count, items
from test_leave_cancellation import cancel
from test_leave_requests import approve_all, ask, leave
from test_long_leave import approved
from test_my_attendance import at
from test_on_duty_shifts import duty_type, on_duty
from test_own_day_swaps import move
from test_punch_corrections import Org, decide, review
from test_punch_roster_check import check
from test_shift_swaps import covers, month_of, next_month, plan, swap_submit, today, whole

DAY = timedelta(days=1)
same = "對象當天和你同班別，不需調班。"


def view(conn, actor, unit, day):
    return check(conn, "hr.roster_unit_view(%s, %s, %s)", actor, unit, day.replace(day=1))


def off(conn, actor, unit, day):
    return [(row["employeeId"], row["date"]) for row in view(conn, actor, unit, day)["leaveDays"]]


def month_end():
    """The last day of next month."""
    return (next_month(1) + timedelta(days=32)).replace(day=1) - DAY


def night(ward, person, day):
    """A night shift, with the morning after on a roster in force too."""
    ward.shift(person, day, (at(day, 22), at(day, 30)))
    ward.preset(person, day + DAY, "OFF")


# --- 單位班表 ----------------------------------------------------------------------------------------------------------

def test_only_whole_approved_leave_takes_a_person_off(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    first, second, third = next_month(10), next_month(11), next_month(12)
    for day in (first, second, third):
        ward.day_shift(org.staff, day)
    ward.preset(org.other, first, "OFF")
    case = whole(conn, org.staff, first, kind="sick", substitutes=covers((first, org.other)))["caseId"]
    assert off(conn, org.other, org.unit, first) == []
    leave(conn, org.other, "swapConfirm", caseId=case)
    assert decide(conn, org.head, case, "approve", 2)["effective"] is False
    # Colleagues learn nothing of a leave still being decided.
    assert off(conn, org.other, org.unit, first) == []
    decide(conn, org.chief, case, "approve", 3, hospital_action="notify")
    part = ask(conn, org.staff, at(second, 8), at(second, 12))["caseId"]
    approve_all(conn, org, part)

    expected = [(org.staff, str(first))]
    seen = view(conn, org.other, org.unit, first)
    assert off(conn, org.other, org.unit, first) == expected and "sick" not in str(seen)
    assert set(seen["leaveDays"][0]) == {"employeeId", "date"}
    # The shift itself stays, next to the one of whoever covers it.
    working = {row["employeeId"] for row in seen["days"] if row["date"] == str(first) and row["kind"] == "work"}
    assert working == {org.staff, org.other}
    # Whoever manages the unit from outside gets these days, and no one else does.
    assert view(conn, org.chief, org.unit, first) == {"leaveDays": seen["leaveDays"]}
    assert view(conn, Org(conn).staff, org.unit, first) is None

    # The rest of the partly taken shift on another leave: together they take it whole.
    rest = ask(conn, org.staff, at(second, 13), at(second, 17), kind="sick")["caseId"]
    approve_all(conn, org, rest)
    assert off(conn, org.other, org.unit, first) == expected + [(org.staff, str(second))]

    back = cancel(conn, org.staff, case)["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=back)
    decide(conn, org.head, back, "approve", 2)
    decide(conn, org.chief, back, "approve", 3, hospital_action="notify")
    assert off(conn, org.other, org.unit, first) == [(org.staff, str(second))]


def test_a_night_belongs_to_its_work_date_and_long_leave_stays_apart(isolated_db):
    conn = isolated_db
    org = Org(conn)
    last = month_end()
    night(org.ward, org.staff, last)
    case = ask(conn, org.staff, at(last, 22), at(last, 30))["caseId"]
    approve_all(conn, org, case)
    assert off(conn, org.other, org.unit, last) == [(org.staff, str(last))]
    # The week either side of a month shows it too.
    assert off(conn, org.other, org.unit, last + DAY) == [(org.staff, str(last))]

    org.ward.day_shift(org.other, next_month(10))
    approved(conn, org, org.other, next_month(9), next_month(20))
    seen = view(conn, org.staff, org.unit, last)
    assert [row["employeeId"] for row in seen["longLeaves"]] == [org.other]
    assert off(conn, org.staff, org.unit, last) == [(org.staff, str(last))]


# --- 我的申請 ----------------------------------------------------------------------------------------------------------

def listed(conn, person, day):
    return [row["caseId"] for row in month_of(conn, person, day)["applications"]]


def test_what_is_being_decided_shows_in_every_month(isolated_db):
    conn = isolated_db
    org = Org(conn)
    far = (next_month(1) + timedelta(days=40)).replace(day=10)
    now, before = today(), today().replace(day=1) - DAY
    for day in (far, far + 2 * DAY):
        org.ward.day_shift(org.staff, day)
    org.ward.preset(org.staff, far + 3 * DAY, "OFF")
    asked = whole(conn, org.staff, far)["caseId"]
    moved = move(conn, org.staff, far + 2 * DAY, far + 3 * DAY)["caseId"]
    for month in (before, now, far):
        assert set(listed(conn, org.staff, month)) == {asked, moved}
    assert listed(conn, org.other, now) == []

    # Decided, each goes back to its own month.
    approve_all(conn, org, asked)
    review(conn, org.head, int(moved), "return", 1, "請改期")
    assert listed(conn, org.staff, now) == []
    assert set(listed(conn, org.staff, far)) == {asked, moved}
    back = cancel(conn, org.staff, asked)["caseId"]
    assert listed(conn, org.staff, before) == [back]


def test_leave_over_two_months_counts_in_each(isolated_db):
    conn = isolated_db
    org = Org(conn)
    last = month_end()
    org.ward.day_shift(org.staff, last)
    org.ward.day_shift(org.staff, last + DAY)
    case = ask(conn, org.staff, at(last, 8), at(last + DAY, 17))["caseId"]
    approve_all(conn, org, case)
    for day in (last, last + DAY):
        seen = month_of(conn, org.staff, day)
        assert ([row["caseId"] for row in seen["applications"]], seen["monthMinutes"]) == ([case], 480)
    assert month_of(conn, org.staff, last + 40 * DAY)["monthMinutes"] == 0


def test_a_night_at_the_end_counts_in_the_month_it_starts(isolated_db):
    conn = isolated_db
    org = Org(conn)
    last = month_end()
    night(org.ward, org.staff, last)
    case = ask(conn, org.staff, at(last, 22), at(last, 30))["caseId"]
    approve_all(conn, org, case)
    seen, after = (month_of(conn, org.staff, day) for day in (last, last + DAY))
    assert ([row["caseId"] for row in seen["applications"]], seen["monthMinutes"]) == ([case], 480)
    assert (after["applications"], after["monthMinutes"]) == ([], 0)

    # 長假 goes by the same rule.
    night(org.ward, org.other, last)
    approved(conn, org, org.other, last - 9 * DAY, last)
    assert [month_of(conn, org.other, day)["monthMinutes"] for day in (last, last + DAY)] == [480, 0]


# --- 待處理事項 --------------------------------------------------------------------------------------------------------

def waiting(conn, person):
    """The requests that wait for this person, without the news of what others did."""
    return [item["caseId"] for item in items(conn, person, "leave") if item.get("kind") != "update"]


def opened(conn, person):
    """The person opens 請假/調班, as they do to ask: the news of what came back has been read."""
    conn.execute("""
        INSERT INTO hr.home_feature_seen(employee_id, feature, seen_at) VALUES (%s, 'leave', clock_timestamp() + interval '1 day')
        ON CONFLICT (employee_id, feature) DO UPDATE SET seen_at = excluded.seen_at
    """, (person,))


def test_a_newer_leave_takes_the_place_of_a_returned_one(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, later = today() + 3 * DAY, today() + 5 * DAY
    for date in (day, later):
        org.ward.day_shift(org.staff, date)
    old = whole(conn, org.staff, day)["caseId"]
    review(conn, org.head, int(old), "return", 1, "請改假別")
    elsewhere = whole(conn, org.staff, later)["caseId"]
    assert (waiting(conn, org.staff), count(conn, org.staff, "leave")) == ([old], 1)

    opened(conn, org.staff)
    # Asked for anew instead of sent again.
    anew = ask(conn, org.staff, at(day, 8), at(day, 12), kind="sick")["caseId"]
    assert (waiting(conn, org.staff), count(conn, org.staff, "leave")) == ([], 0)
    assert leave(conn, org.staff, "leaveWithdraw", caseId=anew)["caseId"] == anew
    assert waiting(conn, org.staff) == [old]
    anew = ask(conn, org.staff, at(day, 8), at(day, 12), kind="sick")["caseId"]
    review(conn, org.head, int(anew), "return", 1, "請附證明")
    assert set(waiting(conn, org.staff)) == {old, anew}

    # The old one stays in 我的申請, where it can still be dropped.
    row = next(row for row in month_of(conn, org.staff, day)["applications"] if row["caseId"] == old)
    assert row["status"] == "returned"
    assert leave(conn, org.staff, "leaveWithdraw", caseId=old, returned=True)["caseId"] == old
    approve_all(conn, org, elsewhere)
    assert waiting(conn, org.staff) == [anew]


def test_a_newer_swap_takes_the_place_of_a_returned_one(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, other = next_month(10), next_month(12)
    org.ward.day_shift(org.staff, day)
    org.ward.day_shift(org.staff, other)
    for date in (day + DAY, day + 3 * DAY, other + 2 * DAY):
        org.ward.preset(org.staff, date, "OFF")
    old = move(conn, org.staff, day, day + DAY)["caseId"]
    review(conn, org.head, int(old), "return", 1, "請改期")
    assert waiting(conn, org.staff) == [old]
    opened(conn, org.staff)
    # Another day's 調班 has nothing to do with it.
    move(conn, org.staff, other, other + 2 * DAY)
    assert waiting(conn, org.staff) == [old]
    anew = move(conn, org.staff, day, day + 3 * DAY)["caseId"]
    assert (waiting(conn, org.staff), count(conn, org.staff, "leave")) == ([], 0)
    review(conn, org.head, int(anew), "return", 1, "人力不足")
    assert set(waiting(conn, org.staff)) == {old, anew}


# --- 同班別 ------------------------------------------------------------------------------------------------------------

def dates(conn, actor, day, target):
    return leave(conn, actor, "swapDates", date=str(day), targetId=target)


def test_two_on_the_same_shift_do_not_trade_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day, apart = next_month(10), next_month(12)
    late = ward.person()
    for person in (org.staff, org.other):
        ward.day_shift(person, day)
    ward.late_shift(late, day)
    ward.day_shift(org.other, apart)
    ward.preset(org.staff, apart, "OFF")

    asked = dates(conn, org.staff, day, org.other)
    assert (asked["sameShift"], asked["dates"]) == (True, [])
    assert plan(conn, org.staff, day, org.other, day)["problem"] == same
    assert swap_submit(conn, org.staff, day, org.other, day) == {"status": 422, "error": same}
    asked = dates(conn, org.staff, day, late)
    assert (asked["sameShift"], [row["date"] for row in asked["dates"]]) == (False, [str(day)])
    assert plan(conn, org.staff, day, late, day)["problem"] is None

    # 值班 on one of them makes the days differ; on both, they are the same again.
    duty = duty_type(conn, org.unit)
    on_duty(conn, org.other, day, duty)
    asked = dates(conn, org.staff, day, org.other)
    assert (asked["sameShift"], [row["date"] for row in asked["dates"]]) == (False, [str(day)])
    assert plan(conn, org.staff, day, org.other, day)["problem"] is None
    on_duty(conn, org.staff, day, duty)
    assert dates(conn, org.staff, day, org.other)["sameShift"] is True


def test_the_same_shift_on_two_days_is_still_traded(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day, apart = next_month(10), next_month(12)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "OFF")
    org.ward.day_shift(org.other, apart)
    org.ward.preset(org.staff, apart, "OFF")
    asked = dates(conn, org.staff, day, org.other)
    assert (asked["sameShift"], [row["date"] for row in asked["dates"]]) == (False, [str(apart)])
    assert plan(conn, org.staff, day, org.other, apart)["problem"] is None
