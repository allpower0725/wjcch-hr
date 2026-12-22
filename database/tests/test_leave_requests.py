"""Exercise 請假 (leave requests), annual leave and how approved leave changes judging, with synthetic units in
wjcch_db_test."""

from datetime import date, datetime, timedelta

import psycopg
from psycopg.types.json import Jsonb
import pytest

from test_employee_maintenance import WEB_ROLES, department, detail, employee, isolated_db, make_admin, sign_in, token_hash
from test_employee_maintenance_edit import editor, lookups, placed, settle
from test_employee_maintenance_edit import events as employee_events
from test_my_attendance import TAIPEI, Ward, at, attendance, by_date, ends, minute_now, roles, when
from test_punch_corrections import Org, correction, decide, events, ids, review, stamp, state, steps
from test_punch_roster_check import check


def today():
    return datetime.now(TAIPEI).date()


def grants(conn, person, after, until):
    return conn.execute("SELECT granted_on, minutes FROM hr.annual_leave_grants(%s, %s, %s)",
                        (person, after, until)).fetchall()


def balance(conn, person):
    return check(conn, "hr.annual_leave_balance(%s)", person)


def set_opening(conn, person, minutes, set_at=None, by=None):
    conn.execute("""
        INSERT INTO hr.annual_leave_opening(employee_id, minutes, set_at, set_by)
        VALUES (%s, %s, coalesce(%s, statement_timestamp()), coalesce(%s, %s))
        ON CONFLICT (employee_id) DO UPDATE SET minutes = excluded.minutes, set_at = excluded.set_at,
          set_by = excluded.set_by
    """, (person, minutes, set_at, by, person))


def leave_row(conn, person, kind, minutes, status, starts=None, closed_at=None, shifts=(), ends=None):
    """A leave case written straight into the tables, for the calculations that only read them."""
    unit = conn.execute("SELECT department_id FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]
    starts = starts or at(today() + timedelta(days=3), 8)
    submitted = (closed_at - timedelta(hours=1)) if closed_at else None
    case = conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, status, submitted_at,
          closed_at)
        VALUES ('leave', %s, %s, 'employee', %s, coalesce(%s, statement_timestamp()), %s) RETURNING case_id
    """, (person, unit, status, submitted, closed_at)).fetchone()[0]
    conn.execute("""
        INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
    """, (case, person, kind, starts, ends or starts + timedelta(minutes=minutes), minutes, Jsonb(list(shifts))))
    return case


def quote(conn, person, starts, ends):
    return check(conn, "hr.leave_quote(%s, %s, %s)", person, starts, ends)


def quoted(result):
    return (result["minutes"], [(item["date"], item["minutes"], item["whole"]) for item in result["shifts"]],
            result["missingDates"])


def test_annual_leave_grants_follow_seniority(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    until = date(2026, 12, 11)
    person = ward.person(hire_date=date(2020, 3, 15))
    assert grants(conn, person, date.min, until) == [
        (date(2020, 9, 15), 1440), (date(2021, 3, 15), 3360), (date(2022, 3, 15), 4800), (date(2023, 3, 15), 6720),
        (date(2024, 3, 15), 6720), (date(2025, 3, 15), 7200), (date(2026, 3, 15), 7200)]
    senior = ward.person(hire_date=date(2001, 1, 10))
    assert dict(grants(conn, senior, date(2024, 12, 31), until)) == {date(2025, 1, 10): 14400, date(2026, 1, 10): 14400}
    assert dict(grants(conn, senior, date(2010, 12, 31), date(2011, 12, 31))) == {date(2011, 1, 10): 7680}
    leap = ward.person(hire_date=date(2024, 2, 29))
    assert grants(conn, leap, date.min, date(2025, 3, 31)) == [(date(2024, 8, 29), 1440), (date(2025, 2, 28), 3360)]
    month_end = ward.person(hire_date=date(2025, 8, 31))
    assert grants(conn, month_end, date.min, date(2026, 8, 30)) == [(date(2026, 2, 28), 1440)]
    assert grants(conn, ward.person(), date.min, until) == []
    resigned = ward.person(hire_date=date(2020, 3, 15), resign_date=date(2023, 1, 1))
    assert [day for day, _ in grants(conn, resigned, date.min, until)] == [
        date(2020, 9, 15), date(2021, 3, 15), date(2022, 3, 15)]
    assert grants(conn, person, date(2025, 3, 15), until) == [(date(2026, 3, 15), 7200)]


def test_annual_leave_balance_counts_from_the_opening(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    hired = (today() - timedelta(days=10)).replace(year=today().year - 2)
    person = ward.person(hire_date=hired)
    unset = balance(conn, person)
    assert unset["set"] is False
    assert (unset["openingMinutes"], unset["balanceMinutes"], unset["availableMinutes"]) == (None, None, None)
    assert unset["hireDate"] == hired.isoformat()
    assert unset["nextGrant"] == {"date": hired.replace(year=hired.year + 3).isoformat(), "minutes": 6720}

    opened = datetime.now(TAIPEI) - timedelta(days=30)
    set_opening(conn, person, 960, set_at=opened)
    assert balance(conn, person)["balanceMinutes"] == 960 + 4800
    leave_row(conn, person, "annual", 240, "approved", closed_at=opened + timedelta(days=2))
    leave_row(conn, person, "annual", 60, "approved", closed_at=opened - timedelta(days=2))
    leave_row(conn, person, "sick", 480, "approved", closed_at=opened + timedelta(days=3))
    leave_row(conn, person, "annual", 120, "submitted")
    leave_row(conn, person, "annual", 90, "withdrawn", closed_at=opened + timedelta(days=4))
    result = balance(conn, person)
    assert result["set"] is True
    assert (result["openingMinutes"], result["balanceMinutes"], result["pendingMinutes"],
            result["availableMinutes"]) == (960, 960 + 4800 - 240, 120, 960 + 4800 - 240 - 120)
    assert datetime.fromisoformat(result["setAt"]) == opened

    set_opening(conn, person, 480)
    again = balance(conn, person)
    assert (again["balanceMinutes"], again["availableMinutes"]) == (480, 360)


def test_leave_quote_counts_work_time_only(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    day = today() + timedelta(days=3)
    ward.day_shift(person, day)
    whole = quote(conn, person, at(day, 8), at(day, 17))
    assert quoted(whole) == (480, [(day.isoformat(), 480, True)], [])
    assert whole["shifts"][0]["start"] and whole["shifts"][0]["end"]
    assert quoted(quote(conn, person, at(day, 10), at(day, 12))) == (120, [(day.isoformat(), 120, False)], [])
    assert quoted(quote(conn, person, at(day, 12), at(day, 13))) == (0, [], [])

    night, rest, after = (day + timedelta(days=offset) for offset in (1, 2, 3))
    ward.shift(person, night, (at(night, 22), at(night, 30)))
    ward.preset(person, rest, "R")
    ward.day_shift(person, after)
    assert quoted(quote(conn, person, at(rest, 0), at(rest, 6))) == (360, [(night.isoformat(), 360, False)], [])
    assert quoted(quote(conn, person, at(rest, 0), at(after, 17))) == (
        840, [(night.isoformat(), 360, False), (after.isoformat(), 480, True)], [])


def test_leave_quote_skips_days_left_blank(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    month = (today().replace(day=1) + timedelta(days=40)).replace(day=1)
    first, blank, last = (month + timedelta(days=offset) for offset in (9, 10, 11))
    ward.day_shift(person, first)
    ward.day_shift(person, last)
    assert quoted(quote(conn, person, at(first, 8), at(last, 17))) == (
        960, [(first.isoformat(), 480, True), (last.isoformat(), 480, True)], [])
    assert quoted(quote(conn, person, at(blank, 8), at(blank, 17))) == (0, [], [])
    following = (month + timedelta(days=40)).replace(day=1)
    assert quoted(quote(conn, person, at(last, 13), at(following, 17))) == (
        240, [(last.isoformat(), 240, False)], [following.isoformat()])
    assert quoted(quote(conn, ward.person(), at(first, 8), at(first, 17))) == (0, [], [first.isoformat()])


def leave(conn, actor, action, switch=None, **fields):
    return conn.execute("SELECT hr.leave_request_request(%s, %s, %s)",
                        (actor, Jsonb({"action": action, **fields}), switch)).fetchone()[0]


def ask(conn, actor, starts, ends, kind="personal", **fields):
    return leave(conn, actor, "leaveSubmit", type=kind, startsAt=stamp(starts), endsAt=stamp(ends), **fields)


def test_every_leave_type_is_taken(isolated_db):
    conn = isolated_db
    org = Org(conn)
    kinds = ["sick", "personal", "official", "funeral", "marriage", "prenatal", "injury", "maternity", "parental"]
    for number, kind in enumerate(kinds, 1):
        day = today() + timedelta(days=number)
        org.ward.day_shift(org.staff, day)
        case = ask(conn, org.staff, at(day, 8), at(day, 12), kind=kind)["caseId"]
        assert leave_row_of(conn, case)[0] == kind
        assert leave(conn, org.staff, "leaveCase", caseId=case)["leave"]["type"] == kind
    with pytest.raises(psycopg.errors.CheckViolation), conn.transaction():
        conn.execute("UPDATE hr.leave_request SET leave_type = 'nap' WHERE employee_id = %s", (org.staff,))


def half_hour(moment, up=False):
    moment = moment.replace(second=0, microsecond=0)
    floor = moment - timedelta(minutes=moment.minute % 30)
    return floor + timedelta(minutes=30) if up and floor != moment else floor


def leave_row_of(conn, case):
    return conn.execute("""
        SELECT leave_type, starts_at, ends_at, minutes, reason, late_reason FROM hr.leave_request WHERE case_id = %s
    """, (int(case),)).fetchone()


def test_submit_checks_the_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    day = today() + timedelta(days=3)
    ward.day_shift(org.staff, day)

    def failed(message, status=422, starts=None, ends=None, **fields):
        result = ask(conn, org.staff, starts or at(day, 8), ends or at(day, 12), **fields)
        assert result == {"status": status, "error": message}, result

    failed("請選擇假別。", kind="nap")
    assert leave(conn, org.staff, "leaveSubmit", type="sick", startsAt=f"{day} 08:00", endsAt=stamp(at(day, 12))) == {
        "status": 422, "error": "請以半小時為單位選擇時間。"}
    failed("請以半小時為單位選擇時間。", starts=at(day, 8, 15))
    failed("結束時間要晚於開始時間。", ends=at(day, 8))
    early = today() - timedelta(days=8)
    ward.day_shift(org.staff, early)
    failed("只能補申請 7 天內的請假。", starts=at(early, 8), ends=at(early, 12), lateReason="忘了申請")
    failed("這段時間沒有需要請假的上班時段。", starts=at(day, 12), ends=at(day, 13))
    short = day + timedelta(days=1)
    ward.shift(org.staff, short, (at(short, 8), at(short, 12, 15)))
    failed("請假時數至少 0.5 小時。", starts=at(short, 12), ends=at(short, 12, 15))
    failed("請假說明最多 200 字。", reason="說" * 201)
    week = today() - timedelta(days=7)
    ward.day_shift(org.staff, week)
    failed("請填寫補申請原因，最多 200 字。", starts=at(week, 8), ends=at(week, 12))
    failed("請填寫補申請原因，最多 200 字。", starts=at(week, 8), ends=at(week, 12), lateReason="遲" * 201)
    failed("找不到可重新送出的退回案件。", previousCaseId="12345")

    first = ask(conn, org.staff, at(day, 8), at(day, 12), kind="sick", reason="  看醫生 ")["caseId"]
    assert leave_row_of(conn, first) == ("sick", at(day, 8), at(day, 12), 240, "看醫生", None)
    failed("這段時間已有請假申請。", status=409, starts=at(day, 10), ends=at(day, 17))
    assert ask(conn, org.staff, at(day, 13), at(day, 17))["caseId"]
    assert ask(conn, org.staff, at(short, 8), at(short, 12, 15))["caseId"]
    assert leave_row_of(conn, ask(conn, org.staff, at(week, 8), at(week, 12), lateReason=" 忘了 ")["caseId"])[5] == "忘了"

    later = ward.person()
    starts = half_hour(minute_now(), up=True) + timedelta(minutes=30)
    ward.shift(later, starts.astimezone(TAIPEI).date(), (starts, starts + timedelta(hours=2)))
    planned = ask(conn, later, starts, starts + timedelta(hours=2), lateReason="不需要")["caseId"]
    assert leave_row_of(conn, planned)[5] is None

    ago = ward.person()
    begun = half_hour(minute_now()) - timedelta(hours=1)
    ward.shift(ago, begun.astimezone(TAIPEI).date(), (begun, begun + timedelta(hours=4)))
    assert ask(conn, ago, begun, begun + timedelta(hours=1)) == {
        "status": 422, "error": "請填寫補申請原因，最多 200 字。"}

    exempt = ward.person(attendance_required=False, attendance_exception_reason="外派")
    ward.day_shift(exempt, day)
    assert ask(conn, exempt, at(day, 8), at(day, 17))["caseId"]


def test_leave_period_into_a_month_without_an_effective_roster(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month_end = (today().replace(day=1) + timedelta(days=62)).replace(day=1) - timedelta(days=1)
    org.ward.day_shift(org.staff, month_end)
    assert ask(conn, org.staff, at(month_end, 8), at(month_end + timedelta(days=1), 12)) == {
        "status": 422, "error": "請假期間有尚未生效的班表。"}


def test_annual_leave_needs_the_balance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    assert ask(conn, org.staff, at(day, 8), at(day, 12), kind="annual") == {
        "status": 422, "error": "尚未設定特休起始餘額，請洽人事。"}
    set_opening(conn, org.staff, 480)
    first = ask(conn, org.staff, at(day, 8), at(day, 17), kind="annual")["caseId"]
    other = day + timedelta(days=1)
    org.ward.day_shift(org.staff, other)
    assert ask(conn, org.staff, at(other, 8), at(other, 8, 30), kind="annual") == {
        "status": 422, "error": "特休餘額不足。"}
    assert leave(conn, org.staff, "leaveWithdraw", caseId=first) == {"caseId": first, "effective": False}
    assert ask(conn, org.staff, at(other, 8), at(other, 8, 30), kind="annual")["caseId"]


def test_whole_shift_leave_skips_shifts_with_corrections(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() - timedelta(days=2)
    org.ward.day_shift(org.staff, day)
    org.ward.punch(org.staff, at(day, 8, 12))
    org.ward.punch(org.staff, at(day, 17, 5))
    assert correction(conn, org.staff, "correctionSubmit", date=day.isoformat(), inAt=stamp(at(day, 7, 58)),
                      reason="忘記打卡")["caseId"]
    assert ask(conn, org.staff, at(day, 8), at(day, 17), lateReason="補請") == {
        "status": 422, "error": "這班已申請補打卡，不能整班請假。"}
    assert ask(conn, org.staff, at(day, 15), at(day, 17), lateReason="補請")["caseId"]


def approve_all(conn, org, case):
    assert decide(conn, org.head, case, "approve", 1)["effective"] is False
    return decide(conn, org.chief, case, "approve", 2, hospital_action="notify")


def test_leave_follows_the_route(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    route = leave(conn, org.staff, "leaveRoute")
    assert route["steps"] == correction(conn, org.staff, "correctionRoute")["steps"]
    case = ask(conn, org.staff, at(day, 8), at(day, 12))["caseId"]
    assert steps(conn, int(case)) == [
        (1, org.head, "approve", "waiting"), (2, org.chief, "approve", "waiting"), (3, org.executive, "decide", "waiting")]
    assert leave(conn, org.chief, "leaveCase", caseId=case) == {"status": 404, "error": "找不到這件請假申請。"}
    seen = leave(conn, org.staff, "leaveCase", caseId=case)
    assert (seen["type"], seen["status"], seen["canWithdraw"]) == ("leave", "submitted", True)
    assert seen["leave"]["type"] == "personal" and seen["leave"]["minutes"] == 240
    assert [(item["date"], item["minutes"], item["whole"]) for item in seen["leave"]["shifts"]] == [
        (day.isoformat(), 240, False)]
    assert approve_all(conn, org, case) == {"caseId": case, "effective": True}
    assert state(conn, int(case)) == ("approved", True)
    assert "effective" in events(conn, int(case))

    other = day + timedelta(days=1)
    org.ward.day_shift(org.staff, other)
    returned = ask(conn, org.staff, at(other, 8), at(other, 12))["caseId"]
    decide(conn, org.head, returned, "return", 1, reason="請改時間")
    again = ask(conn, org.staff, at(other, 13), at(other, 17), previousCaseId=returned)["caseId"]
    assert leave(conn, org.staff, "leaveCase", caseId=again)["previousCaseId"] == returned
    assert ask(conn, org.staff, at(other, 8), at(other, 12), previousCaseId=returned) == {
        "status": 422, "error": "找不到可重新送出的退回案件。"}
    assert leave(conn, org.other, "leaveWithdraw", caseId=again) == {"status": 404, "error": "找不到這件請假申請。"}
    assert leave(conn, org.staff, "dance") == {"status": 400, "error": "請檢查請假操作。"}


def test_leaves_lists_the_month(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=1)
    org.ward.day_shift(org.staff, day)
    rest = day + timedelta(days=1)
    org.ward.preset(org.staff, rest, "R")
    case = ask(conn, org.staff, at(day, 8), at(day, 12))["caseId"]
    month = day.strftime("%Y-%m")
    result = leave(conn, org.staff, "leaves", month=month, date=day.isoformat())
    assert (result["month"], result["today"]) == (month, today().isoformat())
    assert result["annual"]["set"] is False
    assert [(item["caseId"], item["type"], item["minutes"], item["status"], item["assignee"], item["late"])
            for item in result["applications"]] == [(case, "personal", 240, "submitted", org.name(org.head), False)]
    assert result["prefill"]["date"] == day.isoformat()
    assert when(result["prefill"]["start"]) == at(day, 8) and when(result["prefill"]["end"]) == at(day, 17)
    assert leave(conn, org.staff, "leaves", month=month, date=rest.isoformat())["prefill"] == {
        "date": rest.isoformat(), "problem": "這天是休假，不需請假。"}
    assert leave(conn, org.staff, "leaves", month=month, date=(rest + timedelta(days=1)).isoformat())["prefill"][
        "problem"] == "這天沒有已生效的班表。"
    assert leave(conn, org.staff, "leaves", month="2001-01") == {"status": 422, "error": "請假紀錄只能查看近一年與已生效班表的月份。"}
    approve_all(conn, org, case)
    assert leave(conn, org.staff, "leaves", month=month)["monthMinutes"] == 240
    quote_result = leave(conn, org.staff, "leaveQuote", startsAt=stamp(at(day, 8)), endsAt=stamp(at(day, 17)))
    assert (quote_result["minutes"], quote_result["late"]) == (480, False)


def test_leaves_lists_the_days_leave_can_start(isolated_db):
    conn = isolated_db
    org = Org(conn)
    early, first = today() - timedelta(days=8), today() - timedelta(days=7)
    day, night, rest, blank = (today() + timedelta(days=offset) for offset in (1, 2, 3, 4))
    later = (today().replace(day=1) + timedelta(days=62)).replace(day=3)
    for shift_day in (early, first, day, later):
        org.ward.day_shift(org.staff, shift_day)
    org.ward.shift(org.staff, night, (at(night, 22), at(night, 30)))
    org.ward.preset(org.staff, rest, "R")
    result = leave(conn, org.staff, "leaves", month=first.strftime("%Y-%m"))
    days = {item["date"]: item for item in result["leaveDays"]}
    assert list(days) == [first.isoformat(), day.isoformat(), night.isoformat(), later.isoformat()]
    assert blank.isoformat() not in days and rest.isoformat() not in days
    assert [(when(s["start"]), when(s["end"])) for s in days[day.isoformat()]["segments"]] == [
        (at(day, 8), at(day, 12)), (at(day, 13), at(day, 17))]
    assert days[day.isoformat()]["day"]["kind"] == "work"
    assert [(when(s["start"]), when(s["end"])) for s in days[night.isoformat()]["segments"]] == [
        (at(night, 22), at(night, 30))]


def test_final_approval_rechecks_the_annual_balance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    set_opening(conn, org.staff, 960)
    case = ask(conn, org.staff, at(day, 8), at(day, 17), kind="annual")["caseId"]
    seen = leave(conn, org.head, "leaveCase", caseId=case)
    assert (seen["leave"]["annual"]["balanceMinutes"], seen["leave"]["annual"]["afterMinutes"]) == (960, 480)
    set_opening(conn, org.staff, 0)
    decide(conn, org.head, case, "approve", 1)
    assert decide(conn, org.chief, case, "approve", 2, hospital_action="notify") == {
        "status": 409, "error": "特休餘額不足，請退回申請人。"}
    assert state(conn, int(case)) == ("submitted", False)
    assert events(conn, int(case)) == ["submit", "approve"]


def test_inbox_lists_leave_cases(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    case = ask(conn, org.staff, at(day, 8), at(day, 12), kind="official")["caseId"]
    box = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                Jsonb({"action": "approvalInbox", "type": "leave"}))
    assert ids(box["waiting"]) == [case]
    card = box["waiting"][0]
    assert set(card) == {"kind", "caseId", "applicant", "employeeNo", "unit", "type", "startsAt", "endsAt", "minutes", "byDay", "days", "late",
                         "substitute", "submittedAt", "closedAt", "status", "blockReason"}
    assert (card["applicant"], card["type"], card["minutes"], card["late"], card["status"]) == (
        org.name(org.staff), "official", 240, False, "submitted")
    other = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                  Jsonb({"action": "approvalInbox", "type": "punch_correction"}))
    assert other["waiting"] == []
    seen = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                 Jsonb({"action": "approvalCase", "caseId": case}))
    assert seen["leave"]["type"] == "official" and seen["canReview"] is True


def test_my_leave_requests_follows_the_sign_in(isolated_db):
    conn = isolated_db
    org = Org(conn)
    request = Jsonb({"action": "leaveRoute"})
    assert check(conn, "hr.my_leave_requests(%s, %s)", token_hash(), request) == {"status": 401, "error": "請重新登入。"}
    assert check(conn, "hr.my_leave_requests(%s, %s)", sign_in(conn, org.staff), request) == leave(
        conn, org.staff, "leaveRoute")


def test_identity_switch_reaches_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = today() + timedelta(days=3)
    org.ward.day_shift(org.staff, day)
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)

    def switch(token, action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (admin_login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    token = token_hash()
    key = switch(token, "start", employeeId=org.staff)["switchId"]
    month = day.strftime("%Y-%m")
    assert switch(token, "leaves", month=month) == leave(conn, org.staff, "leaves", month=month)
    assert switch(token, "leaveRoute")["steps"][0]["employee"] == org.name(org.head)
    fields = {"type": "personal", "startsAt": stamp(at(day, 8)), "endsAt": stamp(at(day, 12))}
    assert switch(token, "leaveQuote", **fields)["minutes"] == 240
    assert switch(token, "leaveSubmit", switchId="1", **fields) == {
        "status": 409, "error": "驗收身分已變更，請重新載入再操作。"}
    case = switch(token, "leaveSubmit", switchId=key, **fields)["caseId"]
    assert conn.execute("SELECT employee_id, switch_id FROM hr.approval_case WHERE case_id = %s",
                        (int(case),)).fetchone() == (org.staff, int(key))
    assert conn.execute("SELECT actor_id, switch_id FROM hr.approval_case_event WHERE case_id = %s",
                        (int(case),)).fetchall() == [(org.staff, int(key))]
    assert switch(token, "leaveCase", caseId=case)["canWithdraw"] is True
    assert switch(token, "leaveWithdraw", switchId=key, caseId=case) == {"caseId": case, "effective": False}
    switch(token, "stop")
    assert switch(token, "leaveSubmit", switchId=key, **fields) == {
        "status": 409, "error": "驗收身分已結束，請切回本人。"}


def test_tables_and_functions_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    names = ["annual_leave_balance", "annual_leave_grants", "employee_annual_leave_save", "leave_quote", "leave_request_card", "leave_request_detail",
             "leave_request_request", "my_leave_requests"]
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (names, list(WEB_ROLES))).fetchall()
    entries = {"employee_annual_leave_save", "my_leave_requests"}
    assert functions == [(name, name in entries, "hr", ["hr_web_pilot"] if pilot and name in entries else [])
                         for name in names]
    tables = conn.execute("""
        SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.relnamespace = 'hr'::regnamespace AND c.relkind = 'r' AND r.rolname = ANY(%s)
          AND c.relname IN ('annual_leave_opening', 'leave_request')
        GROUP BY c.relname, c.relrowsecurity, c.relowner ORDER BY c.relname
    """, (list(WEB_ROLES),)).fetchall()
    assert tables == [(name, True, "hr", []) for name in ("annual_leave_opening", "leave_request")]


def taken(conn, person, starts, ends, status="approved", kind="personal"):
    """Leave over [starts, ends) written straight into the tables, closed now unless it is still being approved."""
    closed = None if status == "submitted" else datetime.now(TAIPEI)
    return leave_row(conn, person, kind, int((ends - starts).total_seconds() // 60), status, starts=starts, ends=ends,
                     closed_at=closed)


def test_attendance_counts_approved_leave(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    days = [date(2026, 10, 5) + timedelta(days=offset) for offset in range(8)]
    for day in days:
        ward.day_shift(person, day)
    plan = {0: [(7, 55), (17, 5)], 1: [(10, 5), (17, 0)], 2: [(7, 58), (15, 0)], 3: [(13, 10), (17, 0)],
            4: [(8, 0), (17, 0)], 5: [(8, 0), (17, 0)], 6: [(8, 0), (17, 0)], 7: [(13, 10)]}
    for index, times in plan.items():
        for hour, minute in times:
            ward.punch(person, at(days[index], hour, minute))
    taken(conn, person, at(days[0], 8), at(days[0], 17), kind="sick")
    taken(conn, person, at(days[1], 8), at(days[1], 10))
    taken(conn, person, at(days[2], 15), at(days[2], 17))
    taken(conn, person, at(days[3], 8), at(days[3], 12))
    taken(conn, person, at(days[4], 10), at(days[4], 11))
    pending = taken(conn, person, at(days[5], 8), at(days[5], 17), status="submitted")
    taken(conn, person, at(days[6], 8), at(days[6], 17), status="returned")
    taken(conn, person, at(days[7], 8), at(days[7], 12))
    result = by_date(attendance(conn, person, days[0], days[-1]))

    whole = result[days[0]]["shift"]
    assert whole["leave"] == {"approved": {"minutes": 480, "whole": True, "types": ["sick"]}}
    assert "in" not in whole and "out" not in whole
    assert [role for role, _ in roles(result[days[0]])] == ["extra", "extra"]
    assert ends(result[days[1]]) == (("late", at(days[1], 10, 5), 5), ("ok", at(days[1], 17), None))
    assert result[days[1]]["shift"]["leave"]["approved"] == {"minutes": 120, "whole": False, "types": ["personal"]}
    assert ends(result[days[2]]) == (("ok", at(days[2], 7, 58), None), ("ok", at(days[2], 15), None))
    assert ends(result[days[3]]) == (("late", at(days[3], 13, 10), 10), ("ok", at(days[3], 17), None))
    assert ends(result[days[4]]) == (("ok", at(days[4], 8), None), ("ok", at(days[4], 17), None))
    assert result[days[5]]["shift"]["leave"] == {"pending": {"caseIds": [str(pending)], "whole": True}}
    assert ends(result[days[5]]) == (("ok", at(days[5], 8), None), ("ok", at(days[5], 17), None))
    assert "leave" not in result[days[6]]["shift"]
    assert ends(result[days[7]]) == (("late", at(days[7], 13, 10), 10), ("missing", None, None))


def test_two_partial_leaves_on_one_shift(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    day = date(2026, 10, 6)
    ward.day_shift(person, day)
    ward.punch(person, at(day, 12, 50))
    taken(conn, person, at(day, 8), at(day, 12))
    afternoon = taken(conn, person, at(day, 13), at(day, 17), status="submitted")
    shift = by_date(attendance(conn, person, day, day))[day]["shift"]
    assert shift["leave"] == {"approved": {"minutes": 240, "whole": False, "types": ["personal"]},
                              "pending": {"caseIds": [str(afternoon)], "whole": True}}
    assert shift["in"]["state"] == "ok"
    conn.execute("UPDATE hr.approval_case SET status = 'approved', closed_at = statement_timestamp() WHERE case_id = %s",
                 (afternoon,))
    shift = by_date(attendance(conn, person, day, day))[day]["shift"]
    assert shift["leave"] == {"approved": {"minutes": 480, "whole": True, "types": ["personal"]}}
    assert "in" not in shift


def test_overnight_leave_moves_the_clock_out(isolated_db):
    conn = isolated_db
    ward = Ward(conn)
    person = ward.person()
    night = date(2026, 10, 6)
    ward.shift(person, night, (at(night, 22), at(night, 30)))
    ward.punch(person, at(night, 21, 55))
    ward.punch(person, at(night, 23, 59))
    taken(conn, person, at(night, 24), at(night, 30))
    result = by_date(attendance(conn, person, night, night + timedelta(days=1)))
    assert ends(result[night]) == (("ok", at(night, 21, 55), None), ("early", at(night, 23, 59), 1))
    assert result[night]["shift"]["leave"]["approved"] == {"minutes": 360, "whole": False, "types": ["personal"]}


def test_corrections_skip_whole_shift_leave(isolated_db):
    conn = isolated_db
    org = Org(conn)
    whole, part = (today() - timedelta(days=offset) for offset in (3, 4))
    for day in (whole, part):
        org.ward.day_shift(org.staff, day)
        org.ward.punch(org.staff, at(day, 8, 12))
        org.ward.punch(org.staff, at(day, 17, 5))
    taken(conn, org.staff, at(whole, 8), at(whole, 17), status="submitted")
    taken(conn, org.staff, at(part, 15), at(part, 17), status="submitted")
    listed = {}
    for month in {whole.replace(day=1), part.replace(day=1)}:
        found = check(conn, "hr.punch_correction_request(%s, %s, NULL)", org.staff,
                      Jsonb({"action": "corrections", "month": month.strftime("%Y-%m")}))
        listed.update({item["date"]: item["apply"] for item in found["shifts"]})
    assert whole.isoformat() not in listed
    assert listed[part.isoformat()] == ["in"]
    assert correction(conn, org.staff, "correctionSubmit", date=whole.isoformat(), inAt=stamp(at(whole, 7, 58)),
                      reason="忘記打卡") == {"status": 422, "error": "這班已請假，不需補打卡。"}
    assert correction(conn, org.staff, "correctionSubmit", date=part.isoformat(), inAt=stamp(at(part, 7, 58)),
                      reason="忘記打卡")["caseId"]


def annual_save(conn, login, request):
    return conn.execute("SELECT hr.employee_annual_leave_save(%s, %s)", (login, Jsonb(request))).fetchone()[0]


def test_employee_annual_leave_save(isolated_db):
    conn = isolated_db
    people, _, unit, login = editor(conn)
    head = people["department"]
    options = lookups(conn)
    inside = placed(conn, unit, options, hire_date=date(2020, 5, 6))
    outside = placed(conn, department(conn, 1, "sibling"), options)
    hours = {"status": 422, "error": "請輸入 0 到 2400 小時、以 0.5 小時為單位的時數。"}

    assert annual_save(conn, token_hash(), {"employeeId": inside, "minutes": 960}) == {"status": 401, "error": "請重新登入。"}
    assert annual_save(conn, sign_in(conn, people["employee"]), {"employeeId": inside, "minutes": 960}) == {
        "status": 403, "error": "沒有使用「員工資料維護」的權限。"}
    assert annual_save(conn, login, {"employeeId": outside, "minutes": 960}) == {
        "status": 404, "error": "找不到這位員工，請重新載入。"}
    assert annual_save(conn, login, {"employeeId": head, "minutes": 960}) == {
        "status": 403, "error": "不能設定自己的特休起始餘額。"}
    for minutes in (135, -30, 144030, 1.5):
        assert annual_save(conn, login, {"employeeId": inside, "minutes": minutes}) == hours
    assert annual_save(conn, login, {"employeeId": inside, "minutes": 960, "note": "說" * 201}) == {
        "status": 422, "error": "備註最多 200 字。"}
    for malformed in ({"employeeId": inside}, {"employeeId": "1", "minutes": 960}, {"employeeId": inside, "minutes": "960"},
                      {"employeeId": inside, "minutes": 960, "note": 3}, {"employeeId": inside, "minutes": 960, "extra": 1}):
        assert annual_save(conn, login, malformed) == {"status": 400, "error": "特休資料的格式有誤，請重新載入後再試。"}
    assert conn.execute("SELECT count(*) FROM hr.annual_leave_opening WHERE employee_id = %s", (inside,)).fetchone()[0] == 0

    first = annual_save(conn, login, {"employeeId": inside, "minutes": 960, "note": " 上線前結餘 "})
    assert (first["employee"]["employeeId"], first["employee"]["annualLeave"]["openingMinutes"]) == (inside, 960)
    assert first["employee"]["annualLeave"]["set"] is True
    assert employee_events(conn, inside)[-1] == ("updated", head, [
        {"field": "annualLeaveOpening", "before": None, "after": "16 小時", "note": "上線前結餘"}])
    assert conn.execute("SELECT set_by FROM hr.annual_leave_opening WHERE employee_id = %s", (inside,)).fetchone()[0] == head
    assert conn.execute("SELECT current_setting('hr.employee_actor', true)").fetchone()[0] == ""

    settle(conn)
    earlier = conn.execute("""
        UPDATE hr.annual_leave_opening SET set_at = set_at - interval '1 day' WHERE employee_id = %s RETURNING set_at
    """, (inside,)).fetchone()[0]
    annual_save(conn, login, {"employeeId": inside, "minutes": 990, "note": "  "})
    assert employee_events(conn, inside)[-1][2] == [{"field": "annualLeaveOpening", "before": "16 小時", "after": "16.5 小時"}]
    assert conn.execute("SELECT set_at FROM hr.annual_leave_opening WHERE employee_id = %s", (inside,)).fetchone()[0] > earlier
    assert detail(conn, login, inside)["employee"]["annualLeave"]["openingMinutes"] == 990

    admin = make_admin(conn)
    mine = annual_save(conn, sign_in(conn, admin), {"employeeId": admin, "minutes": 0})
    assert mine["employee"]["annualLeave"]["openingMinutes"] == 0
