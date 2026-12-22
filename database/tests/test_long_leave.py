"""Exercise 長假 (leave asked for by day): sending it, how it meets shifts, rosters, 調班 and 代班, and who sees what,
with synthetic units in wjcch_db_test."""

from datetime import datetime, timedelta

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_employee_maintenance import WEB_ROLES, isolated_db, make_admin, sign_in, token_hash
from test_home_attention import count, next_month, roster_request, roster_waits
from test_leave_requests import approve_all, ask, leave, leave_row, taken, today
from test_my_attendance import TAIPEI, at, attendance, by_date, ends
from test_punch_corrections import Org, decide, state
from test_punch_roster_check import check
from test_shift_swaps import covers, leave_quote, plan, swap_submit, whole


def away(conn, actor, first, last, kind="maternity", action="leaveSubmit", **fields):
    """What the 長假 form sends: the first and the last day away."""
    return leave(conn, actor, action, type=kind, byDay=True, firstDate=str(first), lastDate=str(last), **fields)


def approved(conn, org, actor, first, last, **fields):
    case = away(conn, actor, first, last, **fields)["caseId"]
    assert approve_all(conn, org, case)["effective"] is True
    return case


def month_after(day, count_=1):
    for _ in range(count_):
        day = (day.replace(day=1) + timedelta(days=32)).replace(day=1)
    return day


def next_day(month, number):
    return month.replace(day=number)


def refusal(message, status=422):
    return {"status": status, "error": message}


def draft_save(conn, actor, unit, person, month, days, kind="work", revision=None):
    if revision is None:
        revision = conn.execute("""
            SELECT coalesce(max(revision), 0) FROM hr.roster_version
            WHERE department_id = %s AND month_start = %s AND status = 'draft'
        """, (unit, month)).fetchone()[0]
    times = ([480], [960]) if kind == "work" else ([], [])
    code = {"work": "D", "off": "R", None: None}[kind]
    if kind == "work":
        code = conn.execute("""
            SELECT code FROM hr.roster_shift_type WHERE department_id IS NULL AND kind = 'work' AND is_active AND NOT legacy
            ORDER BY sort_order LIMIT 1""").fetchone()[0]
    return conn.execute("""
        SELECT hr.roster_draft_save(%s, %s, %s, %s, %s, %s::date[], %s, %s::integer[], %s::integer[], %s, NULL, false)
    """, (actor, unit, person, month, revision, days, kind, *times, code)).fetchone()[0]


def send_roster(conn, org, person, month, revision):
    return roster_request(conn, person, "memberSubmit", unitId=org.unit, employeeId=person,
                          month=month.strftime("%Y-%m"), revision=revision)


def test_long_leave_reaches_months_without_a_roster(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first = today() + timedelta(days=2)
    org.ward.day_shift(org.staff, first)
    last = first + timedelta(days=120)
    quoted = away(conn, org.staff, first, last, action="leaveQuote")
    assert (quoted["days"], quoted["minutes"], quoted["late"], quoted["missingDates"]) == (121, 480, False, [])
    assert [(s["date"], s["whole"]) for s in quoted["shifts"]] == [(str(first), True)]
    # The rest of a month with an effective roster is known to be off; later months are not rostered yet.
    assert quoted["unrosteredDays"] == (last - month_after(first)).days + 1

    case = away(conn, org.staff, first, last, reason="待產")["caseId"]
    assert conn.execute("SELECT by_day, starts_at, ends_at, minutes FROM hr.leave_request WHERE case_id = %s",
                        (int(case),)).fetchone() == (True, at(first, 0), at(last + timedelta(days=1), 0), 480)
    seen = leave(conn, org.staff, "leaveCase", caseId=case)["leave"]
    assert (seen["byDay"], seen["days"], seen["type"]) == (True, 121, "maternity")
    card = check(conn, "hr.leave_request_card(%s)", int(case))
    assert (card["byDay"], card["days"]) == (True, 121)

    # Nobody rostered at all still can: the leave takes no hours yet.
    empty = away(conn, org.other, first, last, kind="parental")["caseId"]
    assert conn.execute("SELECT minutes, shifts FROM hr.leave_request WHERE case_id = %s", (int(empty),)).fetchone() == (0, [])
    assert approve_all(conn, org, empty) == {"caseId": empty, "effective": True}

    plain = ask(conn, org.staff, at(first, 8), at(first, 12))
    assert plain == refusal("這段時間已有請假申請。", 409)


def test_long_leave_checks_the_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first = today() + timedelta(days=3)
    assert away(conn, org.staff, first, first, kind="nap") == refusal("請選擇假別。")
    assert away(conn, org.staff, first, first, kind="annual") == refusal("特休請改用「依班次」申請。")
    assert away(conn, org.staff, first, first - timedelta(days=1)) == refusal("結束日不能早於開始日。")
    assert away(conn, org.staff, "2027/01/01", first) == refusal("請選擇開始與結束日期。")
    assert away(conn, org.staff, "2027-02-30", first) == refusal("請假資料格式有誤。")
    assert leave(conn, org.staff, "leaveSubmit", type="sick", byDay=True) == refusal("請選擇開始與結束日期。")
    limit = (first.replace(year=first.year + 2) if (first.month, first.day) != (2, 29)
             else first.replace(year=first.year + 2, day=28))
    assert away(conn, org.staff, first, limit) == refusal("長假一次最長 2 年。")
    early = today() - timedelta(days=8)
    assert away(conn, org.staff, early, first) == refusal("只能補申請 7 天內的請假。")
    begun = today() - timedelta(days=1)
    assert away(conn, org.staff, begun, first) == refusal("請填寫補申請原因，最多 200 字。")
    assert away(conn, org.staff, today(), first, action="leaveQuote")["late"] is False
    assert away(conn, org.staff, begun, first, lateReason="提早生產")["caseId"]
    assert away(conn, org.other, first, limit - timedelta(days=1))["caseId"]

    for change in ("leave_type = 'annual'", "starts_at = starts_at + interval '1 hour'",
                   "ends_at = ends_at - interval '1 hour'", "ends_at = ends_at + interval '3 years'", "minutes = -1"):
        with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
            conn.execute(f"UPDATE hr.leave_request SET {change} WHERE employee_id = %s", (org.other,))
    row = leave_row(conn, org.head, "sick", 480, "submitted")
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("UPDATE hr.leave_request SET minutes = 0 WHERE case_id = %s", (row,))


def test_long_leave_goes_by_the_work_date(isolated_db):
    """A night before the first day is not leave; the night of the last day is, all of it."""
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    base = next_day(month_after(today()), 10)
    before, first, last = base, base + timedelta(days=1), base + timedelta(days=3)
    for night in (before, first, last):
        ward.shift(org.staff, night, (at(night, 22), at(night, 30)))
    quoted = away(conn, org.staff, first, last, action="leaveQuote")
    assert [(s["date"], s["minutes"]) for s in quoted["shifts"]] == [(str(first), 480), (str(last), 480)]
    # Leave for the whole night before, which ends on the first morning, does not overlap the 長假.
    assert ask(conn, org.staff, at(before, 22), at(before, 30))["caseId"]
    case = approved(conn, org, org.staff, first, last)
    days = by_date(attendance(conn, org.staff, before, last + timedelta(days=1)))
    assert "approved" not in days[before]["shift"]["leave"]
    for night in (first, last):
        assert days[night]["shift"]["leave"] == {"approved": {"minutes": 480, "whole": True, "types": ["maternity"]}}
        assert "in" not in days[night]["shift"]
    month = base.replace(day=1)
    assert check(conn, "hr.employee_month_minutes(%s, %s, NULL)", org.staff, month) == {
        "workMinutes": 1440, "leaveMinutes": 960}
    assert [(row["month"], row["leaveAfter"] - row["leaveBefore"]) for row in
            check(conn, "hr.case_month_hours(%s)", int(case))] == [(month.strftime("%Y-%m"), 960)]
    assert leave(conn, org.staff, "leaves", month=month.strftime("%Y-%m"))["monthMinutes"] == 960

    # Another leave is refused by its shifts' dates.
    assert ask(conn, org.staff, at(last, 22), at(last, 30)) == refusal("這段時間已有請假申請。", 409)
    after = last + timedelta(days=1)
    ward.day_shift(org.staff, after + timedelta(days=1))
    assert ask(conn, org.staff, at(after + timedelta(days=1), 8), at(after + timedelta(days=1), 17))["caseId"]
    assert away(conn, org.staff, last, after) == refusal("這段時間已有請假申請。", 409)
    assert away(conn, org.staff, after, after)["caseId"]


def test_a_roster_taking_effect_later_counts_as_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    base = month_after(today(), 2)
    first, last = next_day(base, 5), next_day(month_after(base, 3), 5)
    case = approved(conn, org, org.staff, first, last)
    assert check(conn, "hr.case_month_hours(%s)", int(case)) == []
    org.ward.day_shift(org.staff, next_day(base, 4))
    org.ward.day_shift(org.staff, first)
    assert check(conn, "hr.employee_month_minutes(%s, %s, NULL)", org.staff, base) == {
        "workMinutes": 960, "leaveMinutes": 480}
    assert [row["month"] for row in check(conn, "hr.case_month_hours(%s)", int(case))] == [base.strftime("%Y-%m")]
    days = by_date(attendance(conn, org.staff, next_day(base, 1), next_day(base, 28)))
    assert "leave" not in days[next_day(base, 4)]["shift"]
    assert days[first]["shift"]["leave"]["approved"]["whole"] is True


def test_attendance_month_names_the_days_without_a_shift(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = today().replace(day=1)
    case = away(conn, org.staff, today(), today() + timedelta(days=40))["caseId"]
    assert check(conn, "hr.attendance_month(%s, %s)", org.staff, month)["longLeaves"] == []
    approve_all(conn, org, case)
    end = min(month_after(month) - timedelta(days=1), today() + timedelta(days=40))
    assert check(conn, "hr.attendance_month(%s, %s)", org.staff, month)["longLeaves"] == [
        {"employeeId": org.staff, "first": str(today()), "last": str(end), "type": "maternity"}]


def test_approved_days_take_no_shift(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    held, kept, free = next_day(month, 10), next_day(month, 12), next_day(month, 20)
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [held, free])["revision"] == 1
    case = away(conn, org.staff, held, next_day(month, 15))["caseId"]
    # Until it is approved the roster is edited as before.
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [kept])["revision"] == 2
    approve_all(conn, org, case)
    blocked = refusal("選取的日期已核准長假，不能排班。")
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [kept]) == blocked
    assert draft_save(conn, org.head, org.unit, org.staff, month, [free, kept], kind="off") == blocked
    assert send_roster(conn, org, org.staff, month, 2) == refusal(f"{month.month} 月 10 日已核准長假，請先清除當天的班次。")
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [held, kept], kind=None)["revision"] == 3
    assert draft_save(conn, org.staff, org.unit, org.staff, month, [next_day(month, 16)])["revision"] == 4
    assert send_roster(conn, org, org.staff, month, 4)["submissionId"]
    # Someone else's days are untouched.
    assert "revision" in draft_save(conn, org.other, org.unit, org.other, month, [held])


def test_a_whole_month_away_has_no_roster_to_send(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    following = month_after(month)
    middle = next_day(month, 15)

    def stage(actor=org.head, when=month):
        return check(conn, "hr.roster_unit_stage(%s, %s, %s)", actor, org.unit, when)

    def member(actor, when=month):
        return check(conn, "hr.roster_member_states(%s, %s, %s, 25)", actor, org.unit, when)[str(org.staff)]

    total = stage()["total"]
    approved(conn, org, org.staff, today() + timedelta(days=1), middle)
    assert (member(org.staff)["status"], count(conn, org.staff, "roster")) == ("draft", roster_waits())
    # An extension from the next day on makes up the month together with the first one.
    approved(conn, org, org.staff, middle + timedelta(days=1), following + timedelta(days=9), kind="parental")
    mine = member(org.staff)
    assert (mine["status"], mine["canEdit"], mine["canSubmit"]) == ("leave", False, False)
    assert [item["type"] for item in mine["longLeaves"]] == ["maternity", "parental"]
    assert member(org.staff, following)["status"] == "draft"
    assert count(conn, org.staff, "roster") == 0
    assert count(conn, org.other, "roster") == roster_waits()
    assert stage()["total"] == total - 1
    assert stage(when=following)["total"] == total
    assert org.staff not in [row[0] for row in conn.execute(
        "SELECT employee_id FROM hr.roster_packet_members(%s, %s)", (org.unit, month))]

    # The rest of the unit goes on without them.
    saved = draft_save(conn, org.other, org.unit, org.other, month, [middle])
    assert send_roster(conn, org, org.other, month, saved["revision"])["submissionId"]
    assert (stage()["received"], stage()["status"]) == (1, "ready")
    review = roster_request(conn, org.head, "reviewMonth", unitId=org.unit, month=month.strftime("%Y-%m"))
    assert {p["employeeId"]: p["status"] for p in review["people"]}[org.staff] == "leave"
    assert {(item["employeeId"], item["type"]) for item in review["longLeaves"]} == {
        (org.staff, "maternity"), (org.staff, "parental")}


def test_colleagues_do_not_see_the_type(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    approved(conn, org, org.staff, next_day(month, 10), next_day(month_after(month), 20))
    seen = check(conn, "hr.roster_unit_view(%s, %s, %s)", org.other, org.unit, month)["longLeaves"]
    assert seen == [{"employeeId": org.staff, "first": str(next_day(month, 10)),
                     "last": str(month_after(month) + timedelta(days=6))}]
    assert "maternity" not in str(check(conn, "hr.roster_unit_view(%s, %s, %s)", org.other, org.unit, month))
    assert str(org.staff) not in check(conn, "hr.roster_member_states(%s, %s, %s, 25)", org.other, org.unit, month)


def test_long_leave_keeps_out_of_swaps_and_cover(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=5)
    gone, me = ward.person(), ward.person()
    ward.day_shift(me, day)
    ward.preset(gone, day, "OFF")
    ward.preset(org.other, day, "OFF")
    for person in (gone, org.other):
        ward.day_shift(person, day + timedelta(days=1))
    ward.preset(me, day + timedelta(days=1), "OFF")

    def offered():
        shift = leave_quote(conn, me, at(day, 8), at(day, 17))["shifts"][0]
        return {person["employeeId"] for person in shift["candidates"]}

    assert {gone, org.other} <= offered()
    case = away(conn, gone, day - timedelta(days=1), day + timedelta(days=30))["caseId"]
    # From the moment it is sent, not only once approved.
    assert gone not in offered() and org.other in offered()
    assert "已有長假申請" in whole(conn, me, day, substitutes=covers((day, gone)))["error"]
    assert plan(conn, me, day, gone, day + timedelta(days=1))["problem"] == "對象這天已有長假申請，不能調班。"
    assert plan(conn, gone, day + timedelta(days=1), me, day)["problem"] == "你這天已有長假申請，不能調班。"
    leave(conn, gone, "leaveWithdraw", caseId=case)
    assert gone in offered()

    # While a 代班 waits for them on a day off, they cannot go on 長假 over it.
    whole(conn, me, day, substitutes=covers((day, gone)))
    assert away(conn, gone, day, day + timedelta(days=30)) == refusal("這段期間已有處理中的調班或代班申請。", 409)


def test_long_leave_takes_substitutes_for_rostered_shifts(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=4)
    org.ward.day_shift(org.staff, day)
    org.ward.preset(org.other, day, "OFF")
    quoted = away(conn, org.staff, day, day + timedelta(days=90), action="leaveQuote")
    assert org.other in [person["employeeId"] for person in quoted["shifts"][0]["candidates"]]
    case = away(conn, org.staff, day, day + timedelta(days=90), substitutes=covers((day, org.other)))["caseId"]
    leave(conn, org.other, "swapConfirm", caseId=case)
    decide(conn, org.head, case, "approve", 2)
    assert decide(conn, org.chief, case, "approve", 3, hospital_action="notify")["effective"] is True
    assert check(conn, "hr.roster_effective_day(%s, %s)", org.other, day)["kind"] == "work"


def test_long_leave_is_listed_until_it_ends(isolated_db):
    conn = isolated_db
    org = Org(conn)
    this, far = today().replace(day=1), month_after(today(), 3)
    org.ward.day_shift(org.staff, month_after(today()))

    def listed(month):
        return [item["caseId"] for item in leave(conn, org.staff, "leaves", month=month.strftime("%Y-%m"))["applications"]]

    case = away(conn, org.staff, far, month_after(far, 6))["caseId"]
    assert listed(this) == [case] and listed(month_after(this)) == [case]
    item = leave(conn, org.staff, "leaves", month=this.strftime("%Y-%m"))["applications"][0]
    assert (item["byDay"], item["days"]) == (True, (month_after(far, 6) - far).days + 1)
    leave(conn, org.staff, "leaveWithdraw", caseId=case)
    assert listed(this) == [case] and listed(month_after(this)) == []


def test_months_open_a_year_ahead_and_as_far_as_long_leave_goes(isolated_db):
    conn = isolated_db
    org = Org(conn)
    this = today().replace(day=1)
    year_ahead = month_after(this, 12)
    rostered = month_after(this)
    org.ward.day_shift(org.staff, rostered)

    def months(month, person=org.staff):
        return leave(conn, person, "leaves", month=month.strftime("%Y-%m"))

    def last(person=org.staff):
        return months(this, person)["lastMonth"]

    beyond = refusal("請假紀錄只能查看前後一年內的月份。")
    # Someone without a roster or 長假 opens the same year ahead.
    assert last(org.other) == last() == year_ahead.strftime("%Y-%m")
    assert months(year_ahead)["month"] == year_ahead.strftime("%Y-%m")
    assert months(month_after(year_ahead)) == beyond
    # Leave by shift still ends with the last effective roster.
    assert [day["date"] for day in months(this)["leaveDays"]] == [rostered.isoformat()]
    assert months(month_after(rostered))["leaveDays"] == []

    # 長假 ending on a month's last day opens that month and not the next one.
    end = month_after(year_ahead, 3) - timedelta(days=1)
    case = away(conn, org.staff, month_after(this, 2), end)["caseId"]
    assert last() == end.strftime("%Y-%m") and last(org.other) == year_ahead.strftime("%Y-%m")
    assert [item["caseId"] for item in months(end)["applications"]] == [case]
    assert months(month_after(end)) == beyond
    approve_all(conn, org, case)
    assert last() == end.strftime("%Y-%m")
    assert [day["date"] for day in months(this)["leaveDays"]] == [rostered.isoformat()]

    # A withdrawn one no longer counts.
    late = away(conn, org.staff, month_after(year_ahead, 6), month_after(year_ahead, 7))["caseId"]
    assert last() == month_after(year_ahead, 7).strftime("%Y-%m")
    leave(conn, org.staff, "leaveWithdraw", caseId=late)
    assert last() == end.strftime("%Y-%m")

    # An effective roster further ahead opens its month too.
    org.ward.day_shift(org.other, month_after(year_ahead, 2))
    assert last(org.other) == month_after(year_ahead, 2).strftime("%Y-%m")


def test_returned_long_leave_is_sent_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    first = today() + timedelta(days=3)
    case = away(conn, org.staff, first, first + timedelta(days=60))["caseId"]
    decide(conn, org.head, case, "return", 1, reason="請改日期")
    assert count(conn, org.staff, "leave") == 1
    again = away(conn, org.staff, first, first + timedelta(days=50), previousCaseId=case)["caseId"]
    assert state(conn, int(again)) == ("submitted", False)
    assert count(conn, org.staff, "leave") == 0


def test_identity_switch_asks_for_long_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = sign_in(conn, make_admin(conn))
    token = token_hash()

    def switch(action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    key = switch("start", employeeId=org.staff)["switchId"]
    fields = {"type": "maternity", "byDay": True, "firstDate": str(today()), "lastDate": str(today() + timedelta(days=55))}
    assert switch("leaveQuote", **fields)["days"] == 56
    assert switch("leaveSubmit", switchId=key, **fields)["caseId"]


def test_leave_by_shift_is_taken_as_before(isolated_db):
    """hr.leave_taken gives leave by shift its own period on any date."""
    conn = isolated_db
    org = Org(conn)
    day = today() - timedelta(days=3)
    case = taken(conn, org.staff, at(day, 8), at(day, 12))
    assert conn.execute("""
        SELECT hr.leave_taken(l, %s) = tstzrange(l.starts_at, l.ends_at), hr.leave_taken(l, %s) = tstzrange(l.starts_at, l.ends_at)
        FROM hr.leave_request AS l WHERE l.case_id = %s
    """, (day, day - timedelta(days=9), case)).fetchone() == (True, True)
    org.ward.day_shift(org.staff, day)
    org.ward.punch(org.staff, at(day, 12, 58))
    org.ward.punch(org.staff, at(day, 17))
    assert ends(by_date(attendance(conn, org.staff, day, day))[day]) == (
        ("ok", at(day, 12, 58), None), ("ok", at(day, 17), None))


def test_new_functions_are_private(isolated_db):
    names = ["employee_month_shifts", "leave_day_quote", "leave_taken", "long_leaves"]
    rows = isolated_db.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          EXISTS (SELECT 1 FROM pg_roles AS r WHERE r.rolname = ANY(%s) AND has_function_privilege(r.rolname, p.oid, 'EXECUTE'))
        FROM pg_proc AS p WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) ORDER BY p.proname
    """, (list(WEB_ROLES), names)).fetchall()
    assert rows == [(name, False, "hr", False) for name in names]
