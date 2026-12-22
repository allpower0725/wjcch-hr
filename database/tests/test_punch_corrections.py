"""Exercise punch corrections and the shared approval cases with synthetic units, managers and punches in wjcch_db_test."""

from datetime import datetime, timedelta

from psycopg.types.json import Jsonb

from test_employee_maintenance import (
    WEB_ROLES, assign, department, hospital, isolated_db, make_admin, sign_in, token_hash,
)
from test_my_attendance import TAIPEI, Ward, at, attendance, breaks, by_date, judge_breaks_from, minute_now, roles, when
from test_punch_roster_check import check


class Org:
    """A hospital deputy, one department and one unit below it, each with a manager, plus two plain staff in the unit.

    Everyone has a punch account on the ward's devices, so the same people can apply for and approve corrections.
    """

    def __init__(self, conn):
        self.conn = conn
        self.ward = Ward(conn)
        hospital(conn)
        self.top = department(conn, 1, "department")
        self.unit = self.ward.unit
        conn.execute("UPDATE hr.department SET parent_id = %s WHERE department_id = %s", (self.top, self.unit))
        self.executive = self.ward.person(department_id=1)
        self.chief = self.ward.person(department_id=self.top)
        self.head = self.ward.person()
        self.staff = self.ward.person()
        self.other = self.ward.person()
        assign(conn, 1, self.executive, "deputy")
        assign(conn, self.top, self.chief)
        assign(conn, self.unit, self.head)

    def name(self, person):
        return self.conn.execute("SELECT name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]


def open_case(conn, person, previous=None, switch=None):
    return conn.execute("SELECT hr.approval_case_open(%s, 'punch_correction', %s, %s)",
                        (person, previous, switch)).fetchone()[0]


def review(conn, actor, case, action, position=None, reason=None, hospital_action=None):
    return conn.execute("SELECT hr.approval_case_review(%s, %s, %s, %s, %s, %s, NULL)",
                        (actor, case, action, position, reason, hospital_action)).fetchone()[0]


def steps(conn, case):
    return conn.execute("""
        SELECT position, employee_id, action, status FROM hr.approval_case_step WHERE case_id = %s ORDER BY position
    """, (case,)).fetchall()


def events(conn, case):
    return [row[0] for row in conn.execute(
        "SELECT action FROM hr.approval_case_event WHERE case_id = %s ORDER BY event_id", (case,))]


def state(conn, case):
    return conn.execute("SELECT status, closed_at IS NOT NULL FROM hr.approval_case WHERE case_id = %s",
                        (case,)).fetchone()


def view(conn, actor, case):
    return check(conn, "hr.approval_case_view(%s, %s)", actor, case)


def test_route_skips_the_applicant_and_reaches_the_hospital(isolated_db):
    conn = isolated_db
    org = Org(conn)
    assert steps(conn, open_case(conn, org.staff)) == [
        (1, org.head, "approve", "waiting"), (2, org.chief, "approve", "waiting"), (3, org.executive, "decide", "waiting"),
    ]
    assert steps(conn, open_case(conn, org.head)) == [
        (1, org.chief, "approve", "waiting"), (2, org.executive, "decide", "waiting"),
    ]
    # Without a lower step the hospital has to approve; the deputy approves their own correction.
    assert steps(conn, open_case(conn, org.chief)) == [(1, org.executive, "approve", "waiting")]
    assert steps(conn, open_case(conn, org.executive)) == [(1, org.executive, "approve", "waiting")]
    assert conn.execute("""
        SELECT employee_id, department_id, initiator_role, status, block_reason FROM hr.approval_case
        WHERE employee_id = ANY(%s) ORDER BY case_id
    """, ([org.staff, org.head, org.chief, org.executive],)).fetchall() == [
        (org.staff, org.unit, "employee", "submitted", None), (org.head, org.unit, "head", "submitted", None),
        (org.chief, org.top, "head", "submitted", None), (org.executive, 1, "deputy", "submitted", None),
    ]
    assert events(conn, open_case(conn, org.staff)) == ["submit"]


def test_review_follows_the_roster_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    assert review(conn, org.chief, case, "approve", 1) == {"status": 403, "error": "目前身分不可執行此關簽核。"}
    assert review(conn, org.head, case, "approve", 1, "內容正確") == {"caseId": str(case), "effective": False}
    assert state(conn, case) == ("submitted", False)
    assert review(conn, org.head, case, "approve", 1) == {"status": 409, "error": "目前簽核關卡已變更。"}
    assert review(conn, org.chief, case, "approve", 2) == {"status": 422, "error": "請選擇院級知會或簽核。"}
    assert review(conn, org.chief, case, "approve", 2, hospital_action="notify") == {"caseId": str(case), "effective": True}
    assert state(conn, case) == ("approved", True)
    assert steps(conn, case)[-1] == (3, org.executive, "notify", "notified")
    assert events(conn, case) == ["submit", "approve", "approve", "effective", "notify"]
    assert review(conn, org.executive, case, "approve", 3) == {"status": 409, "error": "案件已處理，請重新載入。"}

    second = open_case(conn, org.staff)
    review(conn, org.head, second, "approve", 1)
    assert review(conn, org.chief, second, "approve", 2, hospital_action="approve")["effective"] is False
    assert steps(conn, second)[-1] == (3, org.executive, "approve", "waiting")
    assert review(conn, org.executive, second, "approve", 3) == {"caseId": str(second), "effective": True}
    assert events(conn, second) == ["submit", "approve", "approve", "approve", "effective"]

    # The hospital action is chosen only by the last step below the hospital.
    third = open_case(conn, org.staff)
    assert review(conn, org.head, third, "approve", 1, hospital_action="notify") == {
        "status": 422, "error": "院級動作由院級前一關於核准時決定。"}
    assert review(conn, org.head, third, "approve", 1, "x" * 501) == {"status": 422, "error": "簽核意見最多 500 字。"}


def test_return_reject_and_withdraw(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    assert review(conn, org.head, case, "return", 1) == {"status": 422, "error": "請填寫處理原因，最多 500 字。"}
    assert review(conn, org.head, case, "return", 1, "時間不對") == {"caseId": str(case), "effective": False}
    assert state(conn, case) == ("returned", True)
    assert steps(conn, case)[0] == (1, org.head, "approve", "returned")
    assert review(conn, org.staff, case, "withdraw") == {"status": 409, "error": "案件已處理，請重新載入。"}

    rejected = open_case(conn, org.staff)
    assert review(conn, org.head, rejected, "reject", 1, "不符規定")["effective"] is False
    assert state(conn, rejected) == ("rejected", True)
    assert events(conn, rejected) == ["submit", "reject"]

    approved_once = open_case(conn, org.staff)
    review(conn, org.head, approved_once, "approve", 1)
    assert review(conn, org.staff, approved_once, "withdraw") == {"status": 409, "error": "案件已有簽核動作，無法取回。"}

    fresh = open_case(conn, org.staff)
    assert review(conn, org.head, fresh, "withdraw") == {"status": 403, "error": "只有申請人可以取回。"}
    assert review(conn, org.staff, fresh, "withdraw") == {"caseId": str(fresh), "effective": False}
    assert state(conn, fresh) == ("withdrawn", True)
    assert events(conn, fresh) == ["submit", "withdraw"]
    assert review(conn, org.head, fresh, "dance", 1) == {"status": 409, "error": "案件已處理，請重新載入。"}
    assert review(conn, org.head, open_case(conn, org.staff), "dance", 1) == {"status": 400, "error": "請檢查簽核動作。"}


def test_inactive_approver_blocks_the_case(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    conn.execute("UPDATE hr.department_manager SET end_date = current_date - 1 WHERE employee_id = %s", (org.head,))
    assert review(conn, org.head, case, "approve", 1) == {"status": 403, "error": "目前身分不可執行此關簽核。"}
    assert review(conn, org.chief, case, "approve", 1)["status"] == 403
    assert state(conn, case) == ("submitted", False)
    seen = view(conn, org.staff, case)
    assert seen["blockReason"] == "目前關卡的簽核人已失效，需由管理者處理。"
    assert view(conn, org.head, case)["canReview"] is False


def test_view_follows_the_route(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    mine = view(conn, org.staff, case)
    assert mine["applicant"] == {
        "employeeId": org.staff, "employeeNo": conn.execute(
            "SELECT employee_no FROM hr.employee WHERE employee_id = %s", (org.staff,)).fetchone()[0],
        "name": org.name(org.staff), "unit": conn.execute(
            "SELECT name FROM hr.department WHERE department_id = %s", (org.unit,)).fetchone()[0],
    }
    assert (mine["type"], mine["status"], mine["position"], mine["assignee"]) == (
        "punch_correction", "submitted", 1, org.name(org.head))
    assert (mine["canWithdraw"], mine["canReview"], mine["canResubmit"]) == (True, False, False)
    assert [(step["position"], step["action"], step.get("current", False)) for step in mine["steps"]] == [
        (1, "approve", True), (2, "approve", False), (3, "decide", False)]
    assert [event["action"] for event in mine["events"]] == ["submit"]
    assert mine["events"][0]["actor"] == org.name(org.staff)

    assert view(conn, org.head, case)["canReview"] is True
    assert view(conn, org.chief, case) is None
    assert view(conn, org.executive, case) is None
    assert view(conn, org.other, case) is None

    review(conn, org.head, case, "approve", 1)
    seen = view(conn, org.chief, case)
    assert (seen["canReview"], seen["needsHospitalAction"], seen["hospitalRecipient"]) == (
        True, True, {"employee": org.name(org.executive), "title": None})
    assert view(conn, org.staff, case)["canWithdraw"] is False
    assert view(conn, org.head, case)["canReview"] is False
    assert view(conn, org.executive, case) is None

    review(conn, org.chief, case, "approve", 2, hospital_action="notify")
    told = view(conn, org.executive, case)
    assert (told["status"], told["canReview"], told["closedAt"] is not None) == ("approved", False, True)
    assert view(conn, org.other, case) is None

    returned = open_case(conn, org.staff)
    review(conn, org.head, returned, "return", 1, "請補充")
    assert view(conn, org.staff, returned)["canResubmit"] is True
    assert view(conn, org.chief, returned) is None
    again = open_case(conn, org.staff, previous=returned)
    assert view(conn, org.staff, returned)["canResubmit"] is False
    assert view(conn, org.staff, again)["previousCaseId"] == str(returned)


def this_month():
    return datetime.now(TAIPEI).date().replace(day=1)


def last_month():
    return (this_month() - timedelta(days=1)).replace(day=1)


def last_month_day(day):
    return last_month().replace(day=day)


def stamp(moment):
    return moment.astimezone(TAIPEI).strftime("%Y-%m-%dT%H:%M")


def correction(conn, actor, action, **fields):
    return conn.execute("SELECT hr.punch_correction_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": action, **fields}))).fetchone()[0]


def corrections(conn, actor, month):
    return check(conn, "hr.punch_correction_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "corrections", "month": month.strftime("%Y-%m")}))


def detail(conn, actor, case):
    return check(conn, "hr.punch_correction_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "correctionCase", "caseId": case}))


def listed(result):
    return [(item["date"], item["apply"], item["pending"]) for item in result["shifts"]]


def submit(conn, actor, day, reason="忘記打卡", **times):
    return correction(conn, actor, "correctionSubmit", date=day.isoformat(), reason=reason, **times)


class Days:
    """Last month's closed shifts for one person: late with a clock-out, a missing clock-out, a normal day, and a late
    clock-in without any clock-out."""

    def __init__(self, ward, person):
        self.late, self.missing, self.fine, self.both = (last_month_day(day) for day in (5, 6, 7, 8))
        for day in (self.late, self.missing, self.fine, self.both):
            ward.day_shift(person, day)
        for moment in (at(self.late, 8, 12), at(self.late, 17, 5), at(self.missing, 7, 55),
                       at(self.fine, 7, 50), at(self.fine, 17, 5), at(self.both, 8, 12)):
            ward.punch(person, moment)


def open_shift(ward, person, *punch_offsets):
    """A shift that started three hours ago and ends in an hour, with punches the given minutes after its start."""
    start = minute_now() - timedelta(hours=3)
    today = datetime.now(TAIPEI).date()
    ward.shift(person, today, (start, start + timedelta(hours=4)))
    for minutes in punch_offsets:
        ward.punch(person, start + timedelta(minutes=minutes))
    return today, start


def test_lists_shifts_that_need_a_correction(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    result = corrections(conn, org.staff, last_month())
    assert (result["month"], result["firstMonth"], result["lastMonth"], result["hasAccount"], result["exempt"]) == (
        last_month().strftime("%Y-%m"), last_month().strftime("%Y-%m"), this_month().strftime("%Y-%m"), True, False)
    assert listed(result) == [
        (days.late.isoformat(), ["in"], {}), (days.missing.isoformat(), ["out"], {}), (days.both.isoformat(), ["in", "out"], {}),
    ]
    late = result["shifts"][0]["shift"]
    assert (late["in"]["state"], late["in"]["minutes"], late["out"]["state"]) == ("late", 12, "ok")
    assert result["applications"] == []

    # A late clock-in can be corrected while the shift is still open; a lone afternoon punch is not yet an early leave.
    today, _ = open_shift(org.ward, org.staff, 10)
    assert listed(corrections(conn, org.staff, this_month()))[-1] == (today.isoformat(), ["in"], {})
    open_shift(org.ward, org.other, 130)
    assert listed(corrections(conn, org.other, this_month())) == []

    two_months_ago = (last_month() - timedelta(days=1)).replace(day=1)
    assert corrections(conn, org.staff, two_months_ago) == {"status": 422, "error": "只能查看本月與上個月的補打卡。"}
    assert check(conn, "hr.punch_correction_request(%s, %s, NULL)", org.staff,
                 Jsonb({"action": "corrections", "month": "2026-13"})) == {"status": 422, "error": "請檢查補打卡月份。"}
    assert correction(conn, org.staff, "dance") == {"status": 400, "error": "請檢查補打卡操作。"}


def test_submit_checks_the_rules(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    route = check(conn, "hr.punch_correction_request(%s, %s, NULL)", org.staff, Jsonb({"action": "correctionRoute"}))
    assert [(step["employee"], step["action"]) for step in route["steps"]] == [
        (org.name(org.head), "approve"), (org.name(org.chief), "approve"), (org.name(org.executive), "decide")]
    assert route["blockReason"] is None

    def failed(message, status=422, **fields):
        day = fields.pop("day", days.both)
        assert submit(conn, org.staff, day, **fields) == {"status": status, "error": message}

    failed("請選擇要補打卡的上班或下班。")
    failed("請檢查補打卡時間。", inAt="08:00")
    failed("請填寫原因，最多 200 字。", inAt=stamp(at(days.both, 7, 58)), reason=" ")
    failed("請填寫原因，最多 200 字。", inAt=stamp(at(days.both, 7, 58)), reason="x" * 201)
    failed("這一端沒有需要補打卡的問題。", day=days.late, outAt=stamp(at(days.late, 17, 0)))
    failed("這天沒有需要補打卡的上班班次。", day=last_month_day(9), inAt=stamp(at(last_month_day(9), 8, 0)))
    failed("上班時間要在班次開始前 2 小時到班次結束之間。", inAt=stamp(at(days.both, 17, 0)))
    failed("上班時間要在班次開始前 2 小時到班次結束之間。", inAt=stamp(at(days.both, 5, 59)))
    failed("下班時間要在班次開始後到班次結束後 4 小時之間。", outAt=stamp(at(days.both, 21, 1)))
    failed("上班時間要早於下班時間。", inAt=stamp(at(days.both, 12, 0)), outAt=stamp(at(days.both, 11, 0)))
    old = (last_month() - timedelta(days=1)).replace(day=5)
    org.ward.day_shift(org.staff, old)
    failed("只能申請本月與上個月的補打卡。", day=old, inAt=stamp(at(old, 7, 58)))

    first = submit(conn, org.staff, days.both, inAt=stamp(at(days.both, 7, 58)))
    assert set(first) == {"caseId"}
    month = corrections(conn, org.staff, last_month())
    assert listed(month)[-1] == (days.both.isoformat(), ["out"], {"in": first["caseId"]})
    failed("這一端已有簽核中的申請。", status=409, inAt=stamp(at(days.both, 7, 59)))
    second = submit(conn, org.staff, days.both, outAt=stamp(at(days.both, 17, 2)))
    month = corrections(conn, org.staff, last_month())
    assert days.both.isoformat() not in [item[0] for item in listed(month)]
    assert [(item["caseId"], item["date"], item["status"], item["assignee"]) for item in month["applications"]] == [
        (second["caseId"], days.both.isoformat(), "submitted", org.name(org.head)),
        (first["caseId"], days.both.isoformat(), "submitted", org.name(org.head)),
    ]
    assert datetime.fromisoformat(month["applications"][1]["inAt"]) == at(days.both, 7, 58)
    assert month["applications"][1]["outAt"] is None

    seen = detail(conn, org.staff, first["caseId"])
    assert (seen["caseId"], seen["canWithdraw"], seen["correction"]["date"], seen["correction"]["reason"]) == (
        first["caseId"], True, days.both.isoformat(), "忘記打卡")
    assert seen["correction"]["shift"]["in"]["state"] == "late"
    assert [punch["role"] for punch in seen["correction"]["punches"]] == ["in"]
    assert detail(conn, org.other, first["caseId"]) == {"status": 404, "error": "找不到這件補打卡申請。"}
    assert detail(conn, org.staff, "abc") == {"status": 400, "error": "請檢查補打卡申請。"}
    assert conn.execute("SELECT employee_id, work_date, reason FROM hr.punch_correction WHERE case_id = %s",
                        (int(first["caseId"]),)).fetchone() == (org.staff, days.both, "忘記打卡")


def test_resubmit_after_return_and_withdraw(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    case = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 58)))["caseId"]
    review(conn, org.head, int(case), "return", 1, "請附上說明")
    assert listed(corrections(conn, org.staff, last_month()))[0] == (days.late.isoformat(), ["in"], {})
    assert detail(conn, org.staff, case)["canResubmit"] is True

    again = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 59)), reason="卡機故障", previousCaseId=case)
    assert detail(conn, org.staff, again["caseId"])["previousCaseId"] == case
    assert submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 59)), previousCaseId=case) == {
        "status": 422, "error": "找不到可重新送出的退回案件。"}
    assert submit(conn, org.staff, days.missing, outAt=stamp(at(days.missing, 17, 0)),
                  previousCaseId=again["caseId"]) == {"status": 422, "error": "找不到可重新送出的退回案件。"}

    assert correction(conn, org.other, "correctionWithdraw", caseId=again["caseId"]) == {
        "status": 404, "error": "找不到這件補打卡申請。"}
    assert correction(conn, org.staff, "correctionWithdraw", caseId=again["caseId"]) == {
        "caseId": again["caseId"], "effective": False}
    assert detail(conn, org.staff, again["caseId"])["status"] == "withdrawn"
    assert listed(corrections(conn, org.staff, last_month()))[0] == (days.late.isoformat(), ["in"], {})


def test_overnight_shift_takes_next_day_times(isolated_db):
    conn = isolated_db
    org = Org(conn)
    night = last_month_day(10)
    org.ward.shift(org.staff, night, (at(night, 22), at(night, 30)))
    org.ward.punch(org.staff, at(night, 21, 55))
    assert submit(conn, org.staff, night, outAt=stamp(at(night, 34, 1))) == {
        "status": 422, "error": "下班時間要在班次開始後到班次結束後 4 小時之間。"}
    case = submit(conn, org.staff, night, outAt=stamp(at(night, 30, 10)))["caseId"]
    assert datetime.fromisoformat(detail(conn, org.staff, case)["correction"]["outAt"]) == at(night, 30, 10)


def test_open_shift_accepts_a_late_clock_in(isolated_db):
    conn = isolated_db
    org = Org(conn)
    today, start = open_shift(org.ward, org.staff, 10)
    assert submit(conn, org.staff, today, outAt=stamp(minute_now() - timedelta(minutes=10))) == {
        "status": 422, "error": "下班要在班次結束 30 分鐘後才能申請。"}
    assert submit(conn, org.staff, today, inAt=stamp(minute_now() + timedelta(minutes=5))) == {
        "status": 422, "error": "補打卡時間不能晚於現在。"}
    assert set(submit(conn, org.staff, today, inAt=stamp(start - timedelta(minutes=2)))) == {"caseId"}


def test_my_punch_corrections_follows_the_sign_in(isolated_db):
    conn = isolated_db
    org = Org(conn)
    Days(org.ward, org.staff)
    request = Jsonb({"action": "corrections", "month": last_month().strftime("%Y-%m")})
    assert check(conn, "hr.my_punch_corrections(%s, %s)", token_hash(), request) == {"status": 401, "error": "請重新登入。"}
    assert check(conn, "hr.my_punch_corrections(%s, %s)", sign_in(conn, org.staff), request) == corrections(
        conn, org.staff, last_month())


def inbox(conn, actor):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "approvalInbox", "type": "punch_correction"}))


def decide(conn, actor, case, decision, position, reason=None, hospital_action=None):
    fields = {"caseId": case, "decision": decision, "position": position}
    if reason is not None:
        fields["reason"] = reason
    if hospital_action is not None:
        fields["hospitalAction"] = hospital_action
    return conn.execute("SELECT hr.approval_case_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": "approvalReview", **fields}))).fetchone()[0]


def ids(cards):
    return [card["caseId"] for card in cards]


def test_inbox_lists_my_waiting_notices_and_recent(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    case = submit(conn, org.staff, days.both, inAt=stamp(at(days.both, 7, 58)))["caseId"]
    mine = inbox(conn, org.head)
    assert (ids(mine["waiting"]), mine["notices"], mine["recent"]) == ([case], [], [])
    card = mine["waiting"][0]
    unit = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (org.unit,)).fetchone()[0]
    assert (card["applicant"], card["unit"], card["date"], card["status"], card["blockReason"]) == (
        org.name(org.staff), unit, days.both.isoformat(), "submitted", None)
    assert (when(card["inAt"]), card["outAt"], card["shift"]["in"]["state"]) == (at(days.both, 7, 58), None, "late")
    assert inbox(conn, org.chief) == {"waiting": [], "notices": [], "recent": []}
    assert inbox(conn, org.executive) == {"waiting": [], "notices": [], "recent": []}

    assert decide(conn, org.head, case, "approve", 1) == {"caseId": case, "effective": False}
    assert (ids(inbox(conn, org.head)["waiting"]), ids(inbox(conn, org.head)["recent"])) == ([], [case])
    assert ids(inbox(conn, org.chief)["waiting"]) == [case]
    seen = check(conn, "hr.approval_case_request(%s, %s, NULL)", org.chief, Jsonb({"action": "approvalCase", "caseId": case}))
    assert (seen["canReview"], seen["needsHospitalAction"], seen["correction"]["date"]) == (True, True, days.both.isoformat())
    assert check(conn, "hr.approval_case_request(%s, %s, NULL)", org.other,
                 Jsonb({"action": "approvalCase", "caseId": case})) == {"status": 404, "error": "找不到這件補打卡申請。"}

    assert decide(conn, org.chief, case, "approve", 2, hospital_action="notify") == {"caseId": case, "effective": True}
    told = inbox(conn, org.executive)
    assert (ids(told["notices"]), told["notices"][0]["status"], told["waiting"]) == ([case], "approved", [])
    assert ids(inbox(conn, org.chief)["recent"]) == [case]

    assert decide(conn, org.head, case, "dance", 1) == {"status": 400, "error": "請檢查簽核動作。"}
    assert decide(conn, org.head, "abc", "approve", 1) == {"status": 400, "error": "請檢查補打卡申請。"}
    assert decide(conn, org.head, case, "approve", "first") == {"status": 400, "error": "請檢查簽核關卡。"}
    assert decide(conn, org.head, "999999999", "approve", 1) == {"status": 404, "error": "找不到這件補打卡申請。"}
    assert check(conn, "hr.approval_case_request(%s, %s, NULL)", org.head,
                 Jsonb({"action": "approvalInbox", "type": "shift_swap"})) == {"status": 400, "error": "請檢查簽核類型。"}
    assert decide(conn, org.head, case, "approve", 1)["status"] == 409


def test_attendance_uses_the_approved_correction(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = last_month_day(12)
    org.ward.day_shift(org.staff, day)
    org.ward.punch(org.staff, at(day, 8, 6))

    def judged():
        return by_date(attendance(conn, org.staff, day, day))[day]

    first = submit(conn, org.staff, day, inAt=stamp(at(day, 7, 58)))["caseId"]
    shift = judged()["shift"]
    assert (shift["in"]["state"], shift["in"]["pendingCaseId"], shift["out"]) == ("late", first, {"state": "missing"})
    second = submit(conn, org.staff, day, outAt=stamp(at(day, 17, 2)))["caseId"]
    assert judged()["shift"]["out"] == {"state": "missing", "pendingCaseId": second}

    for case in (first, second):
        decide(conn, org.head, case, "approve", 1)
        decide(conn, org.chief, case, "approve", 2, hospital_action="notify")
    day_ = judged()
    clock_in, clock_out = day_["shift"]["in"], day_["shift"]["out"]
    assert (clock_in["state"], when(clock_in["at"]), clock_in["corrected"], when(clock_in["punchedAt"])) == (
        "ok", at(day, 7, 58), True, at(day, 8, 6))
    assert "pendingCaseId" not in clock_in
    assert clock_out == {"state": "ok", "at": clock_out["at"], "corrected": True}
    assert when(clock_out["at"]) == at(day, 17, 2)
    assert roles(day_) == [("extra", at(day, 8, 6))]
    assert day.isoformat() not in [item[0] for item in listed(corrections(conn, org.staff, last_month()))]
    assert submit(conn, org.staff, day, inAt=stamp(at(day, 7, 50))) == {
        "status": 422, "error": "這一端已核准補打卡，不能再申請。"}

    # A later roster turns the day into a day off: the corrections no longer apply.
    month = day.replace(day=1)
    conn.execute("UPDATE hr.roster_version SET status = 'superseded' WHERE department_id = %s AND month_start = %s",
                 (org.unit, month))
    version = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id, effective_at)
        VALUES (%s, %s, 2, 'effective', %s, now()) RETURNING version_id
    """, (org.unit, month, org.ward.author)).fetchone()[0]
    conn.execute("INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind) VALUES (%s, %s, %s, 'off')",
                 (version, org.staff, day))
    day_ = judged()
    assert (day_["shift"]["kind"], "in" in day_["shift"]) == ("off", False)
    assert roles(day_) == [("extra", at(day, 8, 6))]


def split_day(org, day, *punches):
    """08:00–12:00 and 15:00–19:00 on a day of last month, three hours apart, with punches as (hour, minute)."""
    judge_breaks_from(org.conn, last_month())
    org.ward.shift(org.staff, day, (at(day, 8), at(day, 12)), (at(day, 15), at(day, 19)))
    for hour, minute in punches:
        org.ward.punch(org.staff, at(day, hour, minute))


def test_corrects_the_ends_around_a_break(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = last_month_day(12)
    split_day(org, day, (7, 55), (15, 20), (19, 1))
    month = corrections(conn, org.staff, last_month())
    assert listed(month) == [(day.isoformat(), ["out1", "in1"], {})]

    def around(out=None, in_=None, no=1):
        return [{"no": no, **({"outAt": stamp(out)} if out else {}), **({"inAt": stamp(in_)} if in_ else {})}]

    def failed(message, status=422, **fields):
        assert submit(conn, org.staff, day, **fields) == {"status": status, "error": message}

    failed("請選擇要補打卡的上班或下班。", breaks=[])
    for wrong in ({}, "1", [1], [{"no": 1}], [{"no": 0, "outAt": "2026-11-12T12:00"}], [{"no": 1, "outAt": "12:00"}],
                  around(at(day, 12)) * 2, [{"outAt": "2026-11-12T12:00"}]):
        failed("請檢查補打卡時間。", breaks=wrong)
    failed("這一端沒有需要補打卡的問題。", breaks=around(at(day, 12), no=2))
    failed("這一端沒有需要補打卡的問題。", breaks=around(at(day, 12)), outAt=stamp(at(day, 19)))
    # The clock-out belongs between the start of its part and the next one's, the clock-in from the break to the end.
    outside = "補打卡時間超出該次上班或下班可申請的範圍。"
    failed(outside, breaks=around(at(day, 8)))
    failed(outside, breaks=around(at(day, 15, 1)))
    failed(outside, breaks=around(in_=at(day, 11, 59)))
    failed(outside, breaks=around(in_=at(day, 19)))
    failed("補打卡時間要依上下班的先後順序。", breaks=around(at(day, 14, 0), at(day, 13, 30)))

    first = submit(conn, org.staff, day, breaks=around(at(day, 12, 1)))["caseId"]
    assert listed(corrections(conn, org.staff, last_month())) == [(day.isoformat(), ["in1"], {"out1": first})]
    failed("這一端已有簽核中的申請。", status=409, breaks=around(at(day, 12, 2)))
    second = submit(conn, org.staff, day, breaks=around(in_=at(day, 14, 58)))["caseId"]
    assert listed(corrections(conn, org.staff, last_month())) == []
    application = corrections(conn, org.staff, last_month())["applications"][1]
    assert (application["caseId"], application["inAt"], application["outAt"]) == (first, None, None)
    asked = [(item["no"], when(item["start"]), when(item["end"]), when(item["outAt"]), when(item["inAt"]))
             for item in application["breaks"]]
    assert asked == [(1, at(day, 12), at(day, 15), at(day, 12, 1), None)]
    assert detail(conn, org.staff, first)["correction"]["breaks"] == application["breaks"]
    card = inbox(conn, org.head)["waiting"][0]
    assert (card["caseId"], card["breaks"]) == (first, application["breaks"])

    shift = by_date(attendance(conn, org.staff, day, day))[day]["shift"]
    assert shift["breaks"][0]["out"] == {"state": "missing", "pendingCaseId": first}
    assert shift["breaks"][0]["in"]["pendingCaseId"] == second
    for case in (first, second):
        decide(conn, org.head, case, "approve", 1)
        decide(conn, org.chief, case, "approve", 2, hospital_action="notify")
    day_ = by_date(attendance(conn, org.staff, day, day))[day]
    assert breaks(day_) == [(1, at(day, 12), at(day, 15), ("ok", at(day, 12, 1), None), ("ok", at(day, 14, 58), None))]
    clock_in = day_["shift"]["breaks"][0]["in"]
    assert (clock_in["corrected"], when(clock_in["punchedAt"])) == (True, at(day, 15, 20))
    # The punch replaced becomes an extra one; the ends of the shift keep theirs.
    assert roles(day_) == [("in", at(day, 7, 55)), ("extra", at(day, 15, 20)), ("out", at(day, 19, 1))]
    failed("這一端已核准補打卡，不能再申請。", breaks=around(at(day, 12, 5)))
    # The other cases stay without breaks in what they return.
    days = Days(org.ward, org.staff)
    plain = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 58)))["caseId"]
    assert "breaks" not in detail(conn, org.staff, plain)["correction"]


def test_one_case_corrects_every_end_and_can_be_sent_again(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = last_month_day(12)
    split_day(org, day)
    assert listed(corrections(conn, org.staff, last_month())) == [(day.isoformat(), ["in", "out1", "in1", "out"], {})]
    all_day = {"inAt": stamp(at(day, 7, 58)), "outAt": stamp(at(day, 19, 2)),
               "breaks": [{"no": 1, "outAt": stamp(at(day, 12, 1)), "inAt": stamp(at(day, 14, 57))}]}
    outside = {"status": 422, "error": "補打卡時間超出該次上班或下班可申請的範圍。"}
    assert submit(conn, org.staff, day, inAt=stamp(at(day, 12))) == outside
    assert submit(conn, org.staff, day, outAt=stamp(at(day, 15))) == outside
    order = {"status": 422, "error": "補打卡時間要依上下班的先後順序。"}
    assert submit(conn, org.staff, day, **{**all_day, "inAt": stamp(at(day, 11)),
                                           "breaks": [{"no": 1, "outAt": stamp(at(day, 10))}]}) == order
    assert submit(conn, org.staff, day, **{**all_day, "outAt": stamp(at(day, 16)),
                                           "breaks": [{"no": 1, "inAt": stamp(at(day, 17))}]}) == order

    case = submit(conn, org.staff, day, **all_day)["caseId"]
    review(conn, org.head, int(case), "return", 1, "請附上說明")
    assert listed(corrections(conn, org.staff, last_month()))[0][1:] == (["in", "out1", "in1", "out"], {})
    again = submit(conn, org.staff, day, **all_day, previousCaseId=case)["caseId"]
    assert listed(corrections(conn, org.staff, last_month())) == []
    assert correction(conn, org.staff, "correctionWithdraw", caseId=again)["effective"] is False
    assert len(listed(corrections(conn, org.staff, last_month()))) == 1
    # Three of the four go through; what an approved one covers is no longer asked for.
    last = submit(conn, org.staff, day, inAt=all_day["inAt"], breaks=all_day["breaks"])["caseId"]
    decide(conn, org.head, last, "approve", 1)
    decide(conn, org.chief, last, "approve", 2, hospital_action="notify")
    assert listed(corrections(conn, org.staff, last_month())) == [(day.isoformat(), ["out"], {})]

    # Another shift that day, with its break at another time, does not take the times asked for around the old one.
    conn.execute("UPDATE hr.roster_version SET status = 'superseded' WHERE department_id = %s AND month_start = %s",
                 (org.unit, day.replace(day=1)))
    org.ward.versions[day.replace(day=1)] = conn.execute("""
        INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id, effective_at)
        VALUES (%s, %s, 2, 'effective', %s, now()) RETURNING version_id
    """, (org.unit, day.replace(day=1), org.ward.author)).fetchone()[0]
    org.ward.shift(org.staff, day, (at(day, 8), at(day, 11)), (at(day, 16), at(day, 19)))
    missing = ("missing", None, None)
    assert breaks(by_date(attendance(conn, org.staff, day, day))[day]) == [(1, at(day, 11), at(day, 16), missing, missing)]


def test_the_ends_around_a_break_wait_for_their_part_to_be_over(isolated_db):
    conn = isolated_db
    org = Org(conn)
    now = minute_now()
    start = now - timedelta(hours=6)
    judge_breaks_from(conn, start.date() - timedelta(days=1))
    # The first part ended two hours ago, the second starts in an hour.
    org.ward.shift(org.staff, start.date(), (start, start + timedelta(hours=4)),
                   (start + timedelta(hours=7), start + timedelta(hours=9)))
    org.ward.punch(org.staff, start)
    day = start.date()
    if day >= last_month():
        assert submit(conn, org.staff, day, breaks=[{"no": 1, "inAt": stamp(start + timedelta(hours=6))}]) == {
            "status": 422, "error": "中間的下班與上班要在該時段結束 30 分鐘後才能申請。"}
        assert submit(conn, org.staff, day, breaks=[{"no": 1, "outAt": stamp(now + timedelta(minutes=5))}]) == {
            "status": 422, "error": "補打卡時間不能晚於現在。"}
        assert set(submit(conn, org.staff, day, breaks=[{"no": 1, "outAt": stamp(start + timedelta(hours=4))}])) == {
            "caseId"}


def test_review_access_counts_corrections(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    case = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 58)))["caseId"]
    decide(conn, org.head, case, "approve", 1)
    decide(conn, org.chief, case, "approve", 2, hospital_action="notify")
    conn.execute("UPDATE hr.department_manager SET end_date = current_date - 1 WHERE employee_id = %s", (org.executive,))

    def access(person):
        return check(conn, "hr.roster_review_access(%s)", person)

    assert (access(org.executive), access(org.other), access(org.head)) == (True, False, True)


def test_identity_switch_applies_and_approves(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)

    def switch(token, action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (admin_login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    def read(token, action, login=None, **fields):
        return check(conn, "hr.admin_identity_switch_request(%s, %s, %s, 25, false)", login or admin_login, token,
                     Jsonb({"action": action, **fields}))

    token = token_hash()
    key = switch(token, "start", employeeId=org.staff)["switchId"]
    month = last_month().strftime("%Y-%m")
    assert read(token, "corrections", month=month) == corrections(conn, org.staff, last_month())
    assert read(token, "correctionRoute")["steps"][0]["employee"] == org.name(org.head)
    fields = {"date": days.late.isoformat(), "inAt": stamp(at(days.late, 7, 58)), "reason": "忘記打卡"}
    assert switch(token, "correctionSubmit", switchId="1", **fields) == {
        "status": 409, "error": "驗收身分已變更，請重新載入再操作。"}
    case = switch(token, "correctionSubmit", switchId=key, **fields)["caseId"]
    assert conn.execute("SELECT employee_id, switch_id FROM hr.approval_case WHERE case_id = %s",
                        (int(case),)).fetchone() == (org.staff, int(key))
    assert conn.execute("SELECT actor_id, switch_id FROM hr.approval_case_event WHERE case_id = %s",
                        (int(case),)).fetchall() == [(org.staff, int(key))]
    assert read(token, "correctionCase", caseId=case)["canWithdraw"] is True

    head_token = token_hash()
    head_key = switch(head_token, "start", employeeId=org.head)["switchId"]
    assert ids(read(head_token, "approvalInbox", type="punch_correction")["waiting"]) == [case]
    assert switch(head_token, "approvalReview", switchId=head_key, caseId=case, decision="approve", position=1) == {
        "caseId": case, "effective": False}
    events = read(head_token, "approvalCase", caseId=case)["events"]
    assert [(event["action"], event["actor"], event.get("operatedBy")) for event in events] == [
        ("submit", org.name(org.staff), org.name(admin)), ("approve", org.name(org.head), org.name(admin))]
    assert read(head_token, "approvalInbox", login=sign_in(conn, org.other), type="punch_correction")["status"] == 403
    assert read(token, "corrections", month=month)["status"] == 409


def test_tables_and_internal_functions_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    names = ["approval_case_needs_hospital_action", "approval_case_open", "approval_case_request", "approval_case_review",
             "approval_case_view", "approval_personal_route", "my_approval_cases", "my_punch_corrections",
             "punch_correction_card", "punch_correction_detail", "punch_correction_request", "punch_correction_state"]
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (names, list(WEB_ROLES))).fetchall()
    entries = {"my_approval_cases", "my_punch_corrections"}
    assert functions == [(name, name in entries, "hr", granted if name in entries else []) for name in names]
    tables = conn.execute("""
        SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.relnamespace = 'hr'::regnamespace AND c.relkind = 'r' AND r.rolname = ANY(%s)
          AND c.relname IN ('approval_case', 'approval_case_step', 'approval_case_event', 'punch_correction',
            'punch_correction_break')
        GROUP BY c.relname, c.relrowsecurity, c.relowner ORDER BY c.relname
    """, (list(WEB_ROLES),)).fetchall()
    assert tables == [(name, True, "hr", []) for name in
                      ("approval_case", "approval_case_event", "approval_case_step", "punch_correction",
                       "punch_correction_break")]
