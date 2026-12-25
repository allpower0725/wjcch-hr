"""Exercise 我的資料 update requests: sending, routing, reviewing and applying them, with synthetic staff."""

from uuid import uuid4

from psycopg.types.json import Jsonb

from test_employee_maintenance import (
    WEB_ROLES, assign, department, employee, hospital, isolated_db, make_admin, sign_in, token_hash,
)
from test_punch_roster_check import check

CONTACT_KEYS = ("mobilePhone", "phoneArea", "phoneNumber", "phoneExt", "email", "addressCity", "addressDistrict",
                "addressDetail")
MALFORMED = {"status": 400, "error": "申請資料的格式有誤，請重新載入後再試。"}
CONFLICT = {"status": 409, "error": "送出後人事已更新這部分資料，請退回讓申請人依最新資料重新送出。"}
UNASSIGNED = "院級承接人待分派，已列入管理者待處理。"


def contact(**values):
    return {key: values.get(key) for key in CONTACT_KEYS}


def school(row_id=None, name=None, major=None, highest=False):
    return {"id": row_id, "school": name, "major": major, "highest": highest}


def license_row(row_id=None, kind=None, number=None, start=None, end=None, forever=False):
    return {"id": row_id, "licenseTypeId": kind, "certificateNo": number, "validFrom": start, "validTo": end,
            "noExpiry": forever}


class Org:
    """The hospital head, a department with its head and a unit below it, a department without a head, and staff."""

    def __init__(self, conn):
        self.conn = conn
        hospital(conn)
        self.top = department(conn, 1, "department")
        self.unit = department(conn, self.top)
        self.headless = department(conn, 1, "department")
        self.executive = employee(conn, 1)
        self.direct = employee(conn, 1)
        self.chief = employee(conn, self.top)
        self.head = employee(conn, self.unit)
        self.staff = employee(conn, self.unit)
        self.other = employee(conn, self.unit)
        self.lonely = employee(conn, department(conn, self.headless))
        assign(conn, 1, self.executive)
        assign(conn, self.top, self.chief)
        assign(conn, self.unit, self.head)
        self.logins = {}

    def login(self, person):
        if person not in self.logins:
            self.logins[person] = sign_in(self.conn, person)
        return self.logins[person]

    def name(self, person):
        return self.conn.execute("SELECT name FROM hr.employee WHERE employee_id = %s", (person,)).fetchone()[0]

    def unit_name(self, unit):
        return self.conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (unit,)).fetchone()[0]


def license_type(conn, active=True):
    name = f"合成證照{uuid4().hex[:6]}"
    kind = conn.execute("INSERT INTO hr.license_type(name, is_active) VALUES (%s, %s) RETURNING license_type_id",
                        (name, active)).fetchone()[0]
    return kind, name


def my_profile(conn, login):
    return conn.execute("SELECT hr.my_profile(%s)", (login,)).fetchone()[0]


def ask(conn, login, action, **fields):
    return conn.execute("SELECT hr.my_profile_change(%s, %s)", (login, Jsonb({"action": action, **fields}))).fetchone()[0]


def submit(conn, login, section, value, **fields):
    return ask(conn, login, "profileSubmit", section=section, value=value, **fields)


def decide(conn, actor, case, decision, reason=None):
    fields = {"caseId": case, "decision": decision, "position": 1}
    if reason is not None:
        fields["reason"] = reason
    return conn.execute("SELECT hr.approval_case_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": "approvalReview", **fields}))).fetchone()[0]


def inbox(conn, actor):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor,
                 Jsonb({"action": "approvalInbox", "type": "profile_change"}))


def opened(conn, actor, case):
    return check(conn, "hr.approval_case_request(%s, %s, NULL)", actor, Jsonb({"action": "approvalCase", "caseId": case}))


def stored_contact(conn, person):
    row = conn.execute("""
        SELECT mobile_phone, phone_area, phone_number, phone_ext, email, address_city, address_district, address_detail
        FROM hr.employee WHERE employee_id = %s
    """, (person,)).fetchone()
    return dict(zip(CONTACT_KEYS, row))


def case_state(conn, case):
    return conn.execute("SELECT status, closed_at IS NOT NULL FROM hr.approval_case WHERE case_id = %s",
                        (int(case),)).fetchone()


def case_events(conn, case):
    return conn.execute("SELECT action, actor_id FROM hr.approval_case_event WHERE case_id = %s ORDER BY event_id",
                        (int(case),)).fetchall()


def shown(request, *keys):
    return {key: request[key] for key in keys}


def test_reviewer_is_the_department_head_or_the_hospital(isolated_db):
    conn = isolated_db
    org = Org(conn)
    hospital_name = org.unit_name(1)

    def reviewer(person):
        return my_profile(conn, org.login(person))["reviewer"]

    def expected(person, unit, role, self_review=False, block=None):
        return {"name": org.name(person) if person else None, "title": None, "unit": unit, "role": role,
                "hospital": unit == hospital_name, "self": self_review, "blockReason": block}

    assert reviewer(org.staff) == expected(org.chief, org.unit_name(org.top), "head")
    assert reviewer(org.head) == expected(org.chief, org.unit_name(org.top), "head")
    # The department head, a department without a head and a person directly under the hospital go to the hospital.
    assert reviewer(org.chief) == expected(org.executive, hospital_name, "head")
    assert reviewer(org.lonely) == expected(org.executive, hospital_name, "head")
    assert reviewer(org.direct) == expected(org.executive, hospital_name, "head")
    assert reviewer(org.executive) == expected(org.executive, hospital_name, "head", self_review=True)

    acting_top = department(conn, 1, "department")
    acting = employee(conn, acting_top)
    assign(conn, acting_top, acting, "acting")
    member = employee(conn, department(conn, acting_top))
    assert reviewer(member) == expected(acting, org.unit_name(acting_top), "acting")

    # Two people at the hospital leave the hospital step unassigned; each of them approves their own request.
    assign(conn, 1, org.direct, "deputy")
    assert reviewer(org.lonely) == expected(None, hospital_name, None, block=UNASSIGNED)
    assert reviewer(org.direct) == expected(org.direct, hospital_name, "deputy", self_review=True)
    assert reviewer(org.staff) == expected(org.chief, org.unit_name(org.top), "head")


def test_contact_request_checks_like_employee_maintenance(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    assert submit(conn, login, "contact", contact(mobilePhone="0812")) == {
        "status": 400, "error": "手機須為 09 開頭的 10 位數字。", "field": "mobilePhone"}
    assert submit(conn, login, "contact", contact(phoneArea="04")) == {
        "status": 400, "error": "請輸入電話號碼。", "field": "phoneNumber"}
    assert submit(conn, login, "contact", contact(addressDetail="路" * 201)) == {
        "status": 400, "error": "地址最多 200 字。", "field": "addressDetail"}
    assert submit(conn, login, "contact", contact(email=" ")) == {"status": 422, "error": "資料沒有變更。"}
    assert submit(conn, login, "contact", {"mobilePhone": "0912345678"}) == MALFORMED
    assert submit(conn, login, "contact", {**contact(), "note": "x"}) == MALFORMED
    assert submit(conn, login, "phone", contact(mobilePhone="0912345678")) == MALFORMED
    taken = f"taken-{uuid4().hex[:8]}@example.com"
    conn.execute("UPDATE hr.employee SET email = %s WHERE employee_id = %s", (taken, org.other))
    assert submit(conn, login, "contact", contact(email=taken.upper())) == {
        "status": 409, "error": "這個電子郵件已有其他員工使用。", "field": "email"}
    assert submit(conn, login, "contact", contact(mobilePhone="0912345678"), note="字" * 201) == {
        "status": 422, "error": "申請說明最多 200 字。"}

    sent = submit(conn, login, "contact", contact(mobilePhone="０９１２-３４５-６７８", addressCity=" 臺中市 "),
                  note=" 換了新手機 ")
    assert sent == {"caseId": sent["caseId"], "effective": False}
    case = int(sent["caseId"])
    assert stored_contact(conn, org.staff) == contact()
    assert conn.execute("""
        SELECT case_type, status, employee_id, department_id, initiator_role, block_reason FROM hr.approval_case
        WHERE case_id = %s
    """, (case,)).fetchone() == ("profile_change", "submitted", org.staff, org.unit, "employee", None)
    assert conn.execute("""
        SELECT position, employee_id, department_ids, hospital_role, action, status FROM hr.approval_case_step
        WHERE case_id = %s
    """, (case,)).fetchall() == [(1, org.chief, [org.top], None, "approve", "waiting")]
    assert conn.execute("""
        SELECT employee_id, section, before_value, after_value, note, applied_at FROM hr.profile_change WHERE case_id = %s
    """, (case,)).fetchone() == (org.staff, "contact", contact(), contact(mobilePhone="0912345678", addressCity="臺中市"),
                                 "換了新手機", None)
    assert case_events(conn, case) == [("submit", org.staff)]

    assert submit(conn, login, "contact", contact(phoneExt="123")) == {
        "status": 409, "error": "聯絡方式已有審核中的申請，請先取回再修改。"}
    assert "caseId" in submit(conn, login, "education", [school(name="合成大學")])
    requests = my_profile(conn, login)["requests"]
    assert shown(requests["contact"], "caseId", "status", "reviewer", "reason", "before", "after", "note", "blockReason",
                 "canWithdraw", "canResubmit") == {
        "caseId": str(case), "status": "submitted", "reviewer": org.name(org.chief), "reason": None,
        "before": contact(), "after": contact(mobilePhone="0912345678", addressCity="臺中市"), "note": "換了新手機",
        "blockReason": None, "canWithdraw": True, "canResubmit": False}
    assert requests["education"]["status"] == "submitted"
    assert requests["licenses"] is None


def test_list_requests_check_each_row(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    kept = conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
        VALUES (%s, '合成大學', '護理系', true) RETURNING employee_education_id
    """, (org.staff,)).fetchone()[0]
    foreign = conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name) VALUES (%s, '別人的學校') RETURNING employee_education_id
    """, (org.other,)).fetchone()[0]
    retired, retired_name = license_type(conn, active=False)
    active, active_name = license_type(conn)
    held = conn.execute("""
        INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no) VALUES (%s, %s, 'OLD-1')
        RETURNING employee_license_id
    """, (org.staff, retired)).fetchone()[0]
    kept_school = school(kept, "合成大學", "護理系", True)
    kept_license = license_row(held, retired, "OLD-1")

    assert submit(conn, login, "education", [kept_school, school(name="  ")]) == {
        "status": 400, "error": "請輸入學校名稱。", "field": "education", "index": 1, "part": "school"}
    assert submit(conn, login, "education", [kept_school, school(name="合成高中", highest=True)]) == {
        "status": 400, "error": "只能指定一筆最高學歷。", "field": "education", "index": 1, "part": "highest"}
    assert submit(conn, login, "education", [kept_school, school(name="合成大學", major="護理系")]) == {
        "status": 400, "error": "這筆學歷和前面的重複。", "field": "education", "index": 1, "part": "school"}
    assert submit(conn, login, "education", [school(foreign, "別人的學校")]) == MALFORMED
    assert submit(conn, login, "education", [kept_school, kept_school]) == MALFORMED
    assert submit(conn, login, "education", [school(name=f"學校{n}") for n in range(21)]) == MALFORMED
    assert submit(conn, login, "education", [kept_school]) == {"status": 422, "error": "資料沒有變更。"}

    assert submit(conn, login, "licenses", [kept_license, license_row(kind=retired)]) == {
        "status": 400, "error": "這個證照種類已停用，請改選其他種類。", "field": "licenses", "index": 1,
        "part": "licenseTypeId"}
    assert submit(conn, login, "licenses", [kept_license, license_row()]) == {
        "status": 400, "error": "請選擇證照種類。", "field": "licenses", "index": 1, "part": "licenseTypeId"}
    assert submit(conn, login, "licenses", [kept_license, license_row(kind=active, start="2024-02-01",
                                                                       end="2024-01-01")]) == {
        "status": 400, "error": "迄日不能早於起日。", "field": "licenses", "index": 1, "part": "validTo"}
    assert submit(conn, login, "licenses", [kept_license, license_row(kind=active, start="2024-13-01")]) == MALFORMED

    sent = submit(conn, login, "licenses", [kept_license, license_row(kind=active, number="ＡＢ-１２３",
                                                                      start="2024-01-01", end="2030-01-01",
                                                                      forever=True)])
    assert conn.execute("SELECT before_value, after_value FROM hr.profile_change WHERE case_id = %s",
                        (int(sent["caseId"]),)).fetchone() == (
        [{**kept_license, "name": retired_name}],
        [{**kept_license, "name": retired_name},
         {**license_row(kind=active, number="AB-123", start="2024-01-01", forever=True), "name": active_name}])


def test_withdraw_return_resubmit_and_reject(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    first = submit(conn, login, "contact", contact(mobilePhone="0912345678"))["caseId"]
    assert ask(conn, org.login(org.other), "profileWithdraw", caseId=first) == {
        "status": 404, "error": "找不到這件個人資料申請。"}
    assert ask(conn, login, "profileWithdraw", caseId=first) == {"caseId": first, "effective": False}
    assert case_state(conn, first) == ("withdrawn", True)
    assert my_profile(conn, login)["requests"]["contact"] is None

    second = submit(conn, login, "contact", contact(mobilePhone="0912345678"))["caseId"]
    assert decide(conn, org.chief, second, "return") == {"status": 422, "error": "請填寫處理原因，最多 500 字。"}
    assert decide(conn, org.chief, second, "return", "請填市話") == {"caseId": second, "effective": False}
    returned = my_profile(conn, login)["requests"]["contact"]
    assert shown(returned, "status", "reason", "canWithdraw", "canResubmit") == {
        "status": "returned", "reason": "請填市話", "canWithdraw": False, "canResubmit": True}
    assert submit(conn, login, "contact", contact(mobilePhone="0912345678"), previousCaseId=first) == {
        "status": 422, "error": "找不到可重新送出的退回案件。"}
    third = submit(conn, login, "contact", contact(mobilePhone="0912345678", phoneArea="04", phoneNumber="23380000"),
                   previousCaseId=second)["caseId"]
    assert conn.execute("SELECT previous_case_id FROM hr.approval_case WHERE case_id = %s",
                        (int(third),)).fetchone() == (int(second),)
    assert ask(conn, login, "profileWithdraw", caseId=third)["effective"] is False
    assert submit(conn, login, "contact", contact(mobilePhone="0912345678"), previousCaseId=second) == {
        "status": 422, "error": "找不到可重新送出的退回案件。"}

    fourth = submit(conn, login, "contact", contact(mobilePhone="0912345678"))["caseId"]
    assert decide(conn, org.chief, fourth, "reject", "號碼有誤") == {"caseId": fourth, "effective": False}
    assert shown(my_profile(conn, login)["requests"]["contact"], "status", "reason", "canResubmit") == {
        "status": "rejected", "reason": "號碼有誤", "canResubmit": False}
    assert stored_contact(conn, org.staff) == contact()

    # 取消申請: a returned one can be dropped instead of sent again.
    fifth = submit(conn, login, "contact", contact(mobilePhone="0987654321"))["caseId"]
    assert ask(conn, login, "profileWithdraw", caseId=fifth, returned=True)["status"] == 409
    decide(conn, org.chief, fifth, "return", "請填市話")
    assert my_profile(conn, login)["requests"]["contact"]["canResubmit"] is True
    assert ask(conn, login, "profileWithdraw", caseId=fifth, returned=True) == {"caseId": fifth, "effective": False}
    assert case_state(conn, fifth) == ("dropped", True)
    assert my_profile(conn, login)["requests"]["contact"] is None
    assert "caseId" in submit(conn, login, "contact", contact(mobilePhone="0987654321"))
    assert ask(conn, login, "profileWithdraw", caseId="abc") == {"status": 404, "error": "找不到這件個人資料申請。"}
    assert ask(conn, login, "profileSend") == {"status": 400, "error": "請檢查個人資料申請操作。"}


def test_approval_writes_the_section_as_the_applicant(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    case = submit(conn, login, "contact", contact(mobilePhone="0912345678", email="Staff@Example.com"))["caseId"]
    assert decide(conn, org.head, case, "approve") == {"status": 403, "error": "目前身分不可執行此關簽核。"}
    assert decide(conn, org.chief, case, "approve", "已核對") == {"caseId": case, "effective": True}
    assert stored_contact(conn, org.staff) == contact(mobilePhone="0912345678", email="staff@example.com")
    assert case_state(conn, case) == ("approved", True)
    assert case_events(conn, case) == [("submit", org.staff), ("approve", org.chief), ("effective", org.chief)]
    assert conn.execute("SELECT applied_at IS NOT NULL FROM hr.profile_change WHERE case_id = %s",
                        (int(case),)).fetchone() == (True,)
    assert conn.execute("""
        SELECT actor_employee_id FROM hr.employee_change_event WHERE employee_id = %s ORDER BY event_id DESC LIMIT 1
    """, (org.staff,)).fetchone() == (org.staff,)
    assert my_profile(conn, login)["requests"]["contact"]["status"] == "approved"
    assert my_profile(conn, login)["profile"]["mobilePhone"] == "0912345678"

    first, second = (conn.execute("""
        INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
        VALUES (%s, %s, %s, %s) RETURNING employee_education_id
    """, (org.staff, name, major, highest)).fetchone()[0] for name, major, highest in (
        ("合成大學", "護理系", True), ("合成高中", None, False)))
    case = submit(conn, login, "education", [
        school(first, "合成大學", "護理學系", False), school(name="合成研究所", major="護理研究所", highest=True)])["caseId"]
    assert decide(conn, org.chief, case, "approve")["effective"] is True
    assert conn.execute("""
        SELECT employee_education_id = %s, school_name, major_name, is_highest FROM hr.employee_education
        WHERE employee_id = %s ORDER BY school_name
    """, (first, org.staff)).fetchall() == [(True, "合成大學", "護理學系", False), (False, "合成研究所", "護理研究所", True)]
    assert conn.execute("SELECT count(*) FROM hr.employee_education WHERE employee_education_id = %s",
                        (second,)).fetchone() == (0,)

    kind, _ = license_type(conn)
    case = submit(conn, login, "licenses", [license_row(kind=kind, number="RN-1", start="2024-01-01",
                                                        forever=True)])["caseId"]
    assert decide(conn, org.chief, case, "approve")["effective"] is True
    assert conn.execute("""
        SELECT license_type_id, certificate_no, valid_from::text, valid_to, has_no_expiry FROM hr.employee_license
        WHERE employee_id = %s
    """, (org.staff,)).fetchall() == [(kind, "RN-1", "2024-01-01", None, True)]


def test_approval_waits_for_a_fresh_request_when_hr_changed_the_section(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    case = submit(conn, login, "contact", contact(mobilePhone="0912345678"))["caseId"]
    conn.execute("UPDATE hr.employee SET phone_ext = '321' WHERE employee_id = %s", (org.staff,))
    assert decide(conn, org.chief, case, "approve") == CONFLICT
    assert case_state(conn, case) == ("submitted", False)
    assert case_events(conn, case) == [("submit", org.staff)]
    assert stored_contact(conn, org.staff) == contact(phoneExt="321")
    assert decide(conn, org.chief, case, "return", "請依最新資料重送")["effective"] is False

    taken = f"taken-{uuid4().hex[:8]}@example.com"
    case = submit(conn, login, "contact", contact(phoneExt="321", email=taken))["caseId"]
    conn.execute("UPDATE hr.employee SET email = %s WHERE employee_id = %s", (taken, org.other))
    assert decide(conn, org.chief, case, "approve") == {"status": 409, "error": "這個電子郵件已有其他員工使用。"}
    assert case_state(conn, case) == ("submitted", False)

    # Another section changing in the meantime does not stop the request.
    conn.execute("UPDATE hr.employee SET email = NULL WHERE employee_id = %s", (org.other,))
    conn.execute("INSERT INTO hr.employee_education(employee_id, school_name) VALUES (%s, '人事補登')", (org.staff,))
    assert decide(conn, org.chief, case, "approve")["effective"] is True


def test_hospital_head_request_takes_effect_at_once(isolated_db):
    conn = isolated_db
    org = Org(conn)
    sent = submit(conn, org.login(org.executive), "contact", contact(mobilePhone="0911111111"))
    assert sent == {"caseId": sent["caseId"], "effective": True}
    assert stored_contact(conn, org.executive) == contact(mobilePhone="0911111111")
    assert case_events(conn, sent["caseId"]) == [
        ("submit", org.executive), ("approve", org.executive), ("effective", org.executive)]
    assert conn.execute("""
        SELECT position, employee_id, department_ids, hospital_role, status FROM hr.approval_case_step WHERE case_id = %s
    """, (int(sent["caseId"]),)).fetchall() == [(1, org.executive, [1], "head", "approved")]
    assert conn.execute("SELECT initiator_role FROM hr.approval_case WHERE case_id = %s",
                        (int(sent["caseId"]),)).fetchone() == ("head",)


def test_unassigned_or_departed_reviewer_leaves_the_case_waiting(isolated_db):
    conn = isolated_db
    org = Org(conn)
    assign(conn, 1, org.direct, "deputy")
    login = org.login(org.lonely)
    case = submit(conn, login, "contact", contact(mobilePhone="0912345678"))["caseId"]
    assert conn.execute("SELECT block_reason FROM hr.approval_case WHERE case_id = %s",
                        (int(case),)).fetchone() == (UNASSIGNED,)
    assert conn.execute("SELECT employee_id, department_ids, hospital_role FROM hr.approval_case_step WHERE case_id = %s",
                        (int(case),)).fetchone() == (None, [1], None)
    assert decide(conn, org.executive, case, "approve") == {"status": 403, "error": "目前身分不可執行此關簽核。"}
    assert my_profile(conn, login)["requests"]["contact"]["blockReason"] == UNASSIGNED
    assert ask(conn, login, "profileWithdraw", caseId=case)["effective"] is False

    case = submit(conn, org.login(org.staff), "contact", contact(mobilePhone="0912345678"))["caseId"]
    conn.execute("UPDATE hr.department_manager SET end_date = current_date - 1, start_date = current_date - 30"
                 " WHERE employee_id = %s", (org.chief,))
    assert my_profile(conn, org.login(org.staff))["requests"]["contact"]["blockReason"] == (
        "審核人已不再擔任主管，請取回後重新送出。")
    assert decide(conn, org.chief, case, "approve") == {"status": 403, "error": "目前身分不可執行此關簽核。"}


def test_reviewers_see_their_cases_with_before_and_after(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = org.login(org.staff)
    case = submit(conn, login, "contact", contact(mobilePhone="0912345678"), note="換手機")["caseId"]
    waiting = inbox(conn, org.chief)
    assert [card["caseId"] for card in waiting["waiting"]] == [case]
    assert shown(waiting["waiting"][0], "applicant", "employeeNo", "unit", "section", "status", "blockReason") == {
        "applicant": org.name(org.staff),
        "employeeNo": conn.execute("SELECT employee_no FROM hr.employee WHERE employee_id = %s",
                                   (org.staff,)).fetchone()[0],
        "unit": org.unit_name(org.unit), "section": "contact", "status": "submitted", "blockReason": None}
    assert (waiting["notices"], waiting["recent"]) == ([], [])
    assert inbox(conn, org.head)["waiting"] == []

    detail = opened(conn, org.chief, case)
    assert shown(detail, "caseId", "type", "status", "canReview", "canReturn", "canReject", "position") == {
        "caseId": case, "type": "profile_change", "status": "submitted", "canReview": True, "canReturn": True,
        "canReject": True, "position": 1}
    assert detail["profile"] == {"section": "contact", "before": contact(), "after": contact(mobilePhone="0912345678"),
                                 "note": "換手機", "appliedAt": None}
    assert opened(conn, org.other, case) == {"status": 404, "error": "找不到這件個人資料申請。"}
    assert opened(conn, org.staff, case)["canWithdraw"] is True

    decide(conn, org.chief, case, "approve")
    handled = inbox(conn, org.chief)
    assert (handled["waiting"], [card["caseId"] for card in handled["recent"]]) == ([], [case])
    assert opened(conn, org.chief, case)["profile"]["appliedAt"] is not None
    assert check(conn, "hr.roster_review_access(%s)", org.chief) is True


def test_identity_switch_reviews_as_the_target(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = submit(conn, org.login(org.staff), "contact", contact(mobilePhone="0912345678"))["caseId"]
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)
    token = token_hash()

    def switch(action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (admin_login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    key = switch("start", employeeId=org.chief)["switchId"]
    assert [card["caseId"] for card in switch("approvalInbox", type="profile_change")["waiting"]] == [case]
    assert switch("approvalCase", caseId=case)["profile"]["section"] == "contact"
    assert switch("approvalReview", switchId=key, caseId=case, decision="approve", position=1) == {
        "caseId": case, "effective": True}
    assert conn.execute("SELECT action, actor_id, switch_id FROM hr.approval_case_event WHERE case_id = %s"
                        " ORDER BY event_id", (int(case),)).fetchall() == [
        ("submit", org.staff, None), ("approve", org.chief, int(key)), ("effective", org.chief, int(key))]
    assert stored_contact(conn, org.staff) == contact(mobilePhone="0912345678")


def test_requests_follow_the_sign_in(isolated_db):
    assert ask(isolated_db, token_hash(), "profileWithdraw", caseId="1") == {"status": 401, "error": "請重新登入。"}


def test_table_and_functions_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    names = ["approval_case_request", "my_profile", "my_profile_change", "profile_change_apply",
             "profile_change_canonical", "profile_change_card", "profile_change_clean", "profile_change_detail",
             "profile_change_request", "profile_change_route", "profile_change_section", "profile_change_state"]
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (names, list(WEB_ROLES))).fetchall()
    entries = {"my_profile", "my_profile_change"}
    assert functions == [(name, name in entries, "hr", granted if name in entries else []) for name in names]
    assert conn.execute("""
        SELECT c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid = 'hr.profile_change'::regclass AND r.rolname = ANY(%s)
        GROUP BY c.relrowsecurity, c.relowner
    """, (list(WEB_ROLES),)).fetchone() == (True, "hr", [])
    assert conn.execute("""
        SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'approval_case_case_type_check'
    """).fetchone() == ("CHECK ((case_type = ANY (ARRAY['punch_correction'::text, 'profile_change'::text, 'leave'::text, 'shift_swap'::text, 'leave_cancel'::text, 'overtime'::text, 'overtime_correction'::text])))",)
