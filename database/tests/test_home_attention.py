"""Count and list what waits behind each home page card, for the 關注標籤 and the pages' 待處理事項, with synthetic units,
cases, rosters and calendar entries in wjcch_db_test."""

from datetime import datetime, timedelta

from psycopg.types.json import Jsonb

from test_employee_maintenance import WEB_ROLES, department, employee, hospital, isolated_db, make_admin, sign_in, token_hash
from test_leave_requests import approve_all, leave, leave_row
from test_my_attendance import TAIPEI, at, when
from test_punch_corrections import Days, Org, last_month_day, review, split_day, stamp, submit
import test_profile_changes as profile
from test_shift_swaps import covers, swap_submit, today, whole

PERSONAL = {"corrections", "leave", "overtime", "roster"}
LISTED = PERSONAL | {"profile", "calendar"}


def counts(conn, personal=None, own=None):
    return conn.execute("SELECT hr.home_attention_counts(%s, %s, NULL)", (personal, own)).fetchone()[0]


def count(conn, person, card):
    result = counts(conn, personal=person) if card in PERSONAL else counts(conn, own=person)
    if card in LISTED:
        assert len(items(conn, person, card)) == result[card]
    return result[card]


def waits(conn, person, card):
    """The same without the progress of what they sent (test_progress_notices.py)."""
    return sum(item.get("kind") != "update" for item in items(conn, person, card))


def items(conn, person, card):
    """What the page behind the card lists: the same things its label counts."""
    people = (person, None) if card in PERSONAL else (None, person)
    listed = conn.execute("SELECT hr.home_attention_items(%s, %s, NULL, %s)", (*people, card)).fetchone()[0]
    assert set(listed) == {card}
    return listed[card]


def returned_long_ago(conn, case):
    conn.execute("""
        UPDATE hr.approval_case SET submitted_at = statement_timestamp() - interval '32 days',
          closed_at = statement_timestamp() - interval '31 days'
        WHERE case_id = %s
    """, (int(case),))
    conn.execute("""
        UPDATE hr.approval_case_event SET created_at = statement_timestamp() - interval '31 days'
        WHERE case_id = %s AND action <> 'submit'
    """, (int(case),))


def next_month():
    return (datetime.now(TAIPEI).date().replace(day=1) + timedelta(days=32)).replace(day=1)


def roster_waits():
    """How many of next month's unsent rosters a person has waiting: one from the 19th, none before."""
    return int(today().day >= 19)


def roster_request(conn, actor, action, **fields):
    return conn.execute("SELECT hr.roster_approval_request(%s, %s, NULL)",
                        (actor, Jsonb({"action": action, **fields}))).fetchone()[0]


def roster_send(conn, unit, person):
    """Saves one day off in next month's draft for the person and sends it as their personal roster."""
    month = next_month()
    revision = conn.execute("""
        SELECT coalesce(max(revision), 0) FROM hr.roster_version
        WHERE department_id = %s AND month_start = %s AND status = 'draft'
    """, (unit, month)).fetchone()[0]
    saved = conn.execute("""
        SELECT hr.roster_draft_save(%s, %s, %s, %s, %s, ARRAY[%s::date], 'off', '{}'::integer[], '{}'::integer[],
          'R', NULL, false)
    """, (person, unit, person, month, revision, month)).fetchone()[0]
    sent = roster_request(conn, person, "memberSubmit", unitId=unit, employeeId=person, month=month.strftime("%Y-%m"),
                          revision=saved["revision"])
    return sent["submissionId"]


def calendar_entry(conn, actor, title):
    conn.execute("SELECT set_config('hr.calendar_actor', %s, true)", ("" if actor is None else str(actor),))
    entry = conn.execute("""
        INSERT INTO hr.calendar_entry(kind, title, start_date, end_date, content)
        VALUES ('announcement', %s, current_date, current_date, '合成公告內容') RETURNING entry_id
    """, (title,)).fetchone()[0]
    conn.execute("SELECT set_config('hr.calendar_actor', '', true)")
    return entry


def calendar_edit(conn, actor, entry, **fields):
    conn.execute("SELECT set_config('hr.calendar_actor', %s, true)", (str(actor),))
    sets = ", ".join(f"{name} = %s" for name in fields)
    conn.execute(f"UPDATE hr.calendar_entry SET {sets} WHERE entry_id = %s", (*fields.values(), entry))
    conn.execute("SELECT set_config('hr.calendar_actor', '', true)")


def seen(conn, login):
    return conn.execute("SELECT hr.my_calendar_seen(%s)", (login,)).fetchone()[0]


# --- 補打卡 -------------------------------------------------------------------------------------------------------------

def test_corrections_count_days_with_a_missing_end(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    # Only the days with a missing end count: a late clock-in alone does not need a correction.
    assert count(conn, org.staff, "corrections") == 2

    sent = submit(conn, org.staff, days.missing, outAt=stamp(at(days.missing, 17, 0)))["caseId"]
    assert count(conn, org.staff, "corrections") == 1
    # Returned, the day is back with the case for it, and counts once.
    review(conn, org.head, int(sent), "return", 1, "請附上說明")
    assert count(conn, org.staff, "corrections") == 2

    late = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 58)))["caseId"]
    review(conn, org.head, int(late), "return", 1, "請附上說明")
    assert count(conn, org.staff, "corrections") == 3
    again = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 59)), previousCaseId=late)["caseId"]
    assert count(conn, org.staff, "corrections") == 2
    review(conn, org.head, int(again), "return", 1, "請附上說明")
    assert count(conn, org.staff, "corrections") == 3
    returned_long_ago(conn, again)
    assert count(conn, org.staff, "corrections") == 2

    # Someone who does not clock in has no shifts to correct; a returned case still waits on them.
    conn.execute("""
        UPDATE hr.employee SET attendance_required = false, attendance_exception_reason = '合成免打卡' WHERE employee_id = %s
    """, (org.staff,))
    assert count(conn, org.staff, "corrections") == 1
    assert count(conn, org.other, "corrections") == 0


def test_corrections_are_listed_with_the_missing_ends_and_the_reason(isolated_db):
    conn = isolated_db
    org = Org(conn)
    days = Days(org.ward, org.staff)
    listed = items(conn, org.staff, "corrections")
    assert [item["date"] for item in listed] == sorted((item["date"] for item in listed), reverse=True)
    missing = next(item for item in listed if item["date"] == days.missing.isoformat())
    assert (missing["missing"], missing["caseId"], missing["reason"]) == (["out"], None, None)
    assert missing["shift"]["kind"] == "work" and set(missing["shift"]) <= {"kind", "code", "name"}

    sent = submit(conn, org.staff, days.missing, outAt=stamp(at(days.missing, 17, 0)))["caseId"]
    review(conn, org.head, int(sent), "return", 1, "時間與紀錄不符")
    late = submit(conn, org.staff, days.late, inAt=stamp(at(days.late, 7, 58)))["caseId"]
    review(conn, org.head, int(late), "return", 1, "請附上說明")
    listed = {item["date"]: item for item in items(conn, org.staff, "corrections")}
    both, only = listed[days.missing.isoformat()], listed[days.late.isoformat()]
    assert (both["missing"], both["caseId"], both["reason"]) == (["out"], sent, "時間與紀錄不符")
    assert (only["missing"], only["caseId"], only["reason"]) == ([], late, "請附上說明")
    assert only["shift"]["kind"] == "work"


# --- 請假/調班 ----------------------------------------------------------------------------------------------------------

def test_corrections_name_the_missing_ends_around_a_break(isolated_db):
    conn = isolated_db
    org = Org(conn)
    day = last_month_day(12)
    split_day(org, day, (7, 55), (19, 1))
    item = items(conn, org.staff, "corrections")[0]
    assert (count(conn, org.staff, "corrections"), item["missing"]) == (1, ["out1", "in1"])
    assert [(entry["no"], when(entry["start"]), when(entry["end"])) for entry in item["shift"]["breaks"]] == [
        (1, at(day, 12), at(day, 15))]
    assert set(item["shift"]["breaks"][0]) == {"no", "start", "end"}
    submit(conn, org.staff, day, breaks=[{"no": 1, "outAt": stamp(at(day, 12))}])
    assert items(conn, org.staff, "corrections")[0]["missing"] == ["in1"]
    submit(conn, org.staff, day, breaks=[{"no": 1, "inAt": stamp(at(day, 15))}])
    assert count(conn, org.staff, "corrections") == 0


def test_leave_counts_confirmations_and_returned_requests(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me, cover, third = org.staff, org.other, ward.person()
    day, later = today() + timedelta(days=2), today() + timedelta(days=5)
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    assert (count(conn, cover, "leave"), count(conn, me, "leave")) == (1, 0)
    assert leave(conn, cover, "swapConfirm", caseId=case)["effective"] is False
    assert count(conn, cover, "leave") == 0

    review(conn, org.head, int(case), "return", 2, "請改日期")
    assert count(conn, me, "leave") == 1
    assert "caseId" in whole(conn, me, day, previousCaseId=case)
    assert count(conn, me, "leave") == 0

    ward.day_shift(me, later)
    ward.late_shift(third, later)
    swap = swap_submit(conn, me, later, third, later)["caseId"]
    assert count(conn, third, "leave") == 1
    leave(conn, third, "swapConfirm", caseId=swap)
    review(conn, org.head, int(swap), "return", 2, "請改日期")
    assert count(conn, me, "leave") == 1

    # A returned leave counts while it can be sent again: for 30 days after the return, whenever it began.
    an_hour_ago = datetime.now(TAIPEI) - timedelta(hours=1)
    leave_row(conn, me, "personal", 480, "returned", starts=at(today() - timedelta(days=6), 8), closed_at=an_hour_ago)
    assert count(conn, me, "leave") == 2
    leave_row(conn, me, "personal", 480, "returned", starts=at(today() - timedelta(days=8), 8), closed_at=an_hour_ago)
    leave_row(conn, me, "personal", 480, "returned", closed_at=datetime.now(TAIPEI) - timedelta(days=31))
    leave_row(conn, me, "personal", 480, "rejected", closed_at=an_hour_ago)
    assert count(conn, me, "leave") == 3


def test_leave_lists_confirmations_first_and_returned_requests_with_the_reason(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me, cover, third = org.staff, org.other, ward.person()
    day, later, approved = (today() + timedelta(days=days) for days in (2, 5, 8))
    for person, date in ((me, day), (me, later), (me, approved)):
        ward.day_shift(person, date)
    ward.late_shift(third, later)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    # The page has the confirmation itself; the list only says which it is, with nothing about the leave.
    assert items(conn, cover, "leave") == [{"kind": "confirm", "caseId": case}]
    leave(conn, cover, "swapConfirm", caseId=case)
    review(conn, org.head, int(case), "return", 2, "請改日期")

    swap = swap_submit(conn, me, later, third, later)["caseId"]
    leave(conn, third, "swapConfirm", caseId=swap)
    review(conn, org.head, int(swap), "return", 2, "人力不足")

    whole_leave = whole(conn, me, approved)["caseId"]
    approve_all(conn, org, whole_leave)
    given_back = leave(conn, me, "leaveSubmit", cancelCaseId=whole_leave)["caseId"]
    review(conn, org.head, int(given_back), "return", 1, "請附說明")

    # Someone else asks this person to take their shift: that comes before their own returned requests.
    asked = swap_submit(conn, third, later, me, later)["caseId"]
    # The approval of the leave given back comes after everything that waits.
    *listed, news = items(conn, me, "leave")
    assert (news["kind"], news["caseId"], news["state"]) == ("update", whole_leave, "approved")
    assert [(item["kind"], item["caseId"], item.get("reason")) for item in listed] == [
        ("confirm", asked, None), ("leave", case, "請改日期"), ("swap", swap, "人力不足"),
        ("cancel", given_back, "請附說明")]
    assert (listed[1]["byDay"], listed[1]["minutes"]) == (False, 480) and listed[1]["substitute"]
    assert (listed[2]["date"], listed[2]["targetDate"]) == (later.isoformat(), later.isoformat())
    assert listed[3]["endsAt"] is None and listed[3]["beforeEndsAt"]
    for item in listed[1:]:
        assert not {"applicant", "employeeNo", "unit", "status", "blockReason"} & set(item)


# --- 我的班表 ----------------------------------------------------------------------------------------------------------

def test_roster_counts_unsent_and_returned_rosters(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    # Next month's roster waits from the 19th; a returned one waits whatever the day.
    waits = roster_waits()
    assert count(conn, org.staff, "roster") == waits
    assert items(conn, org.staff, "roster") == [{
        "month": month.strftime("%Y-%m"), "unitId": org.unit, "employeeId": org.staff, "status": "draft",
        "reason": None}][:waits]

    submission = roster_send(conn, org.unit, org.staff)
    assert count(conn, org.staff, "roster") == 0
    assert roster_request(conn, org.head, "returnMember", submissionId=submission,
                          reason="請修正")["submissionId"] == submission
    assert count(conn, org.staff, "roster") == 1
    returned, = items(conn, org.staff, "roster")
    assert (returned["month"], returned["status"], returned["reason"]) == (month.strftime("%Y-%m"), "returned", "請修正")
    assert count(conn, org.other, "roster") == waits


# --- 我的資料 ----------------------------------------------------------------------------------------------------------

def test_profile_counts_sections_whose_latest_request_was_returned(isolated_db):
    conn = isolated_db
    org = profile.Org(conn)
    login = org.login(org.staff)
    first = profile.submit(conn, login, "contact", profile.contact(mobilePhone="0912345678"))["caseId"]
    assert count(conn, org.staff, "profile") == 0
    profile.decide(conn, org.chief, first, "return", "請填市話")
    assert count(conn, org.staff, "profile") == 1
    assert items(conn, org.staff, "profile") == [{"section": "contact", "caseId": first, "reason": "請填市話"}]
    second = profile.submit(conn, login, "contact", profile.contact(mobilePhone="0912345678"),
                            previousCaseId=first)["caseId"]
    assert count(conn, org.staff, "profile") == 0
    profile.decide(conn, org.chief, second, "return", "請填市話")
    assert count(conn, org.staff, "profile") == 1
    returned_long_ago(conn, second)
    assert count(conn, org.staff, "profile") == 0


# --- 全院行事曆 --------------------------------------------------------------------------------------------------------

def test_calendar_counts_what_others_changed_since_it_was_opened(isolated_db):
    conn = isolated_db
    hospital(conn)
    unit = department(conn, 1)
    viewer, editor, newcomer = (employee(conn, unit) for _ in range(3))
    login = sign_in(conn, viewer)
    assert seen(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert seen(conn, login) == {"seen": True}
    assert count(conn, viewer, "calendar") == 0
    # Someone who never opened the calendar counts from when the feature went live.
    before = count(conn, newcomer, "calendar")

    added = calendar_entry(conn, editor, "合成院內公告")
    mine = calendar_entry(conn, viewer, "我的合成公告")
    calendar_entry(conn, None, "匯入的合成公告")
    assert count(conn, viewer, "calendar") == 2
    assert count(conn, newcomer, "calendar") == before + 3
    calendar_edit(conn, editor, mine, title="改過的合成公告")
    assert count(conn, viewer, "calendar") == 3
    # What others added is new even once edited; the viewer's own entry that someone edited is changed.
    listed = {item["entryId"]: item for item in items(conn, viewer, "calendar")}
    assert (listed[str(added)]["change"], listed[str(mine)]["change"]) == ("added", "changed")
    assert listed[str(mine)] == {
        "entryId": str(mine), "kind": "announcement", "title": "改過的合成公告", "change": "changed",
        "startDate": listed[str(added)]["startDate"], "endDate": listed[str(added)]["endDate"]}
    calendar_edit(conn, viewer, added, title="我改回的合成公告")
    calendar_edit(conn, editor, mine, deleted_at=datetime.now(TAIPEI))
    assert count(conn, viewer, "calendar") == 1

    assert seen(conn, login) == {"seen": True}
    assert count(conn, viewer, "calendar") == 0
    # A later time never moves back.
    conn.execute("""
        UPDATE hr.home_feature_seen SET seen_at = seen_at + interval '1 day' WHERE employee_id = %s
    """, (viewer,))
    later = conn.execute("SELECT seen_at FROM hr.home_feature_seen WHERE employee_id = %s", (viewer,)).fetchone()[0]
    seen(conn, login)
    assert conn.execute("SELECT seen_at FROM hr.home_feature_seen WHERE employee_id = %s",
                        (viewer,)).fetchone()[0] == later


# --- 管理卡片 ----------------------------------------------------------------------------------------------------------

def test_administrator_cards_count_for_system_administrators_only(isolated_db):
    conn = isolated_db
    hospital(conn)
    plain = employee(conn, department(conn, 1))
    admin = make_admin(conn)
    assert set(counts(conn, own=plain)) == {"profile", "calendar"}
    result = counts(conn, own=admin)
    action = conn.execute("""
        SELECT count(*) FROM jsonb_array_elements(hr.punch_roster_findings()->'findings') AS f WHERE f->>'level' = 'action'
    """).fetchone()[0]
    assert result["admin/punch-roster"] == action

    def run(failure=None):
        return conn.execute("""
            INSERT INTO hr.email_run(trigger, finished_at, failure) VALUES ('schedule', statement_timestamp(), %s)
            RETURNING run_id
        """, (failure,)).fetchone()[0]

    run()
    fine = count(conn, admin, "admin/email-log")
    failed = run("Gmail 拒絕登入")
    assert count(conn, admin, "admin/email-log") == fine + 1
    # A check still running leaves the latest finished one to decide.
    conn.execute("INSERT INTO hr.email_run(trigger) VALUES ('schedule')")
    assert count(conn, admin, "admin/email-log") == fine + 1
    conn.execute("""
        INSERT INTO hr.email_message(run_id, recipient_id, address, status, error)
        VALUES (%s, %s, 'mail@example.test', 'failed', '收件地址無效')
    """, (failed, plain))
    assert count(conn, admin, "admin/email-log") == fine + 2
    conn.execute("""
        INSERT INTO hr.email_message(run_id, recipient_id, address, status, error, created_at)
        VALUES (%s, %s, 'mail@example.test', 'failed', '收件地址無效', statement_timestamp() - interval '2 days')
    """, (failed, plain))
    assert count(conn, admin, "admin/email-log") == fine + 2


# --- Entry points ------------------------------------------------------------------------------------------------------

def test_entry_follows_the_sign_in_and_the_switch_follows_the_person(isolated_db):
    conn = isolated_db
    org = Org(conn)
    Days(org.ward, org.staff)
    assert conn.execute("SELECT hr.my_home_attention(%s, 25, true)", (token_hash(),)).fetchone()[0] == {
        "status": 401, "error": "請重新登入。"}
    login = sign_in(conn, org.staff)
    mine = conn.execute("SELECT hr.my_home_attention(%s, 25, true)", (login,)).fetchone()[0]
    assert mine == counts(conn, org.staff, org.staff) and mine["corrections"] == 2
    assert conn.execute("SELECT hr.my_home_attention(%s, 25, false)", (login,)).fetchone()[0] == counts(
        conn, own=org.staff)

    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)
    token = token_hash()

    def switch(action, login=admin_login, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, 25, false)",
                            (login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    assert switch("homeAttention")["status"] == 409
    switch("start", employeeId=org.staff)
    assert switch("homeAttention") == counts(conn, personal=org.staff)
    assert switch("homeAttention", login=login)["status"] == 403
    switch("stop")
    assert switch("homeAttention")["status"] == 409


def test_the_list_entry_follows_the_sign_in_and_the_switch_follows_the_person(isolated_db):
    conn = isolated_db
    org = Org(conn)
    Days(org.ward, org.staff)

    def mine(login, card):
        return conn.execute("SELECT hr.my_attention_items(%s, NULL, %s)", (login, card)).fetchone()[0]

    assert mine(token_hash(), "corrections") == {"status": 401, "error": "請重新登入。"}
    login = sign_in(conn, org.staff)
    for card in LISTED:
        assert mine(login, card) == {"items": items(conn, org.staff, card)}
    assert len(mine(login, "corrections")["items"]) == 2 and len(mine(login, "roster")["items"]) == roster_waits()
    for card in ("admin/email-log", "approvals", "", None):
        assert mine(login, card)["status"] == 400

    admin_login = sign_in(conn, make_admin(conn))
    token = token_hash()

    def switch(action, **fields):
        return conn.execute("SELECT hr.admin_identity_switch_request(%s, %s, %s, NULL, false)",
                            (admin_login, token, Jsonb({"action": action, **fields}))).fetchone()[0]

    assert switch("homeAttentionItems", card="corrections")["status"] == 409
    switch("start", employeeId=org.staff)
    for card in PERSONAL:
        assert switch("homeAttentionItems", card=card) == {"items": items(conn, org.staff, card)}
    assert switch("homeAttentionItems", card="profile")["status"] == 400
    assert switch("homeAttentionItems")["status"] == 400


def test_table_and_functions_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    granted = ["hr_web_pilot"] if pilot else []
    names = ["home_attention_counts", "home_attention_items", "my_attention_items", "my_calendar_seen",
             "my_home_attention"]
    functions = conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (names, list(WEB_ROLES))).fetchall()
    entries = {"my_attention_items", "my_calendar_seen", "my_home_attention"}
    assert functions == [(name, name in entries, "hr", granted if name in entries else []) for name in names]
    table = conn.execute("""
        SELECT c.relrowsecurity, pg_get_userbyid(c.relowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), '{}'::text[])
        FROM pg_class AS c CROSS JOIN pg_roles AS r
        WHERE c.oid = 'hr.home_feature_seen'::regclass AND r.rolname = ANY(%s)
        GROUP BY c.relrowsecurity, c.relowner
    """, (list(WEB_ROLES),)).fetchone()
    assert table == (True, "hr", [])
