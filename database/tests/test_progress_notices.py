"""簽核進度通知: what someone who sent a request is told on the home page and by email, with synthetic units, cases and
rosters in wjcch_db_test."""

from datetime import timedelta

from psycopg.types.json import Jsonb

import test_overtime as extra
import test_profile_changes as profile
from test_admin_identity_switch import start, switch_request
from test_data_initialization import initialize
from test_email_log import admin_login, email_log
from test_email_notifications import begin, due, finish, give_email, message_to, outcome
from test_employee_maintenance import WEB_ROLES, isolated_db, make_admin, sign_in, token_hash  # noqa: F401
from test_home_attention import counts, items, returned_long_ago
from test_leave_cancellation import cancel
from test_leave_requests import approve_all, leave
from test_my_attendance import at, when
from test_punch_corrections import Org, last_month_day, open_case, review, stamp
from test_roster_aggregation import MONTH, aggregate, org, request, save_off_day, submit_person  # noqa: F401
from test_shift_swaps import covers, swap_submit, today, whole


def updates(conn, person, card):
    return [item for item in items(conn, person, card) if item.get("kind") == "update"]


def told(conn, person, card):
    """The state, step, next approver and reason of each update, newest first."""
    return [(u["of"], u["state"], u["step"], u["next"], u["reason"]) for u in updates(conn, person, card)]


def seen(conn, login, feature, until=None):
    until = until or conn.execute("SELECT clock_timestamp()").fetchone()[0]
    return conn.execute("SELECT hr.my_attention_seen(%s, %s, %s)", (login, feature, until)).fetchone()[0]


def news(conn, *people):
    return [row for row in due(conn, *people) if row[2] == "progress"]


# --- Home page --------------------------------------------------------------------------------------------------------

def test_every_step_is_told_until_the_page_is_opened(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = sign_in(conn, org.staff)
    before = counts(conn, org.staff)["corrections"]
    case = open_case(conn, org.staff)
    assert updates(conn, org.staff, "corrections") == []

    review(conn, org.head, case, "approve", 1)
    [update] = updates(conn, org.staff, "corrections")
    assert (update["caseId"], update["page"], update["path"], update["of"], update["state"], update["step"],
            update["next"], update["reason"]) == (
        str(case), "corrections", f"/corrections?case={case}", "punch_correction", "progress", 1, org.name(org.chief), None)
    assert counts(conn, org.staff)["corrections"] == before + 1
    # No one else hears of it, and what waits on a manager stays as it was.
    for person in (org.other, org.head, org.chief):
        assert updates(conn, person, "corrections") == []

    assert seen(conn, login, "corrections", when(update["at"])) == {"seen": True}
    assert counts(conn, org.staff)["corrections"] == before
    review(conn, org.chief, case, "approve", 2, hospital_action="notify")
    # Two steps since the page was opened are one item with the latest of them.
    assert told(conn, org.staff, "corrections") == [("punch_correction", "approved", None, None, None)]
    assert counts(conn, org.staff)["corrections"] == before + 1
    # Only the page of the card clears it.
    seen(conn, login, "leave")
    assert counts(conn, org.staff)["corrections"] == before + 1
    seen(conn, login, "corrections")
    assert counts(conn, org.staff)["corrections"] == before


def test_a_returned_request_is_listed_once_and_a_rejected_one_until_seen(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = sign_in(conn, org.staff)
    day, later = today() + timedelta(days=2), today() + timedelta(days=5)
    for date in (day, later):
        org.ward.day_shift(org.staff, date)
    case = whole(conn, org.staff, day)["caseId"]
    review(conn, org.head, int(case), "return", 1, "請改日期")
    [listed] = items(conn, org.staff, "leave")
    assert (listed["kind"], listed["caseId"]) == ("leave", case)
    seen(conn, login, "leave")
    assert counts(conn, org.staff)["leave"] == 1

    # Sent again, the case before it is over, whatever was seen of it.
    again = whole(conn, org.staff, day, previousCaseId=case)["caseId"]
    assert items(conn, org.staff, "leave") == []
    rejected = whole(conn, org.staff, later)["caseId"]
    review(conn, org.head, int(rejected), "reject", 1, "人力不足")
    assert told(conn, org.staff, "leave") == [("leave", "rejected", None, None, "人力不足")]
    # Taken back, there is nothing more to tell.
    review(conn, org.head, int(again), "approve", 1)
    assert len(updates(conn, org.staff, "leave")) == 2
    conn.execute("UPDATE hr.approval_case SET status = 'withdrawn', closed_at = statement_timestamp() WHERE case_id = %s",
                 (int(again),))
    assert [u["caseId"] for u in updates(conn, org.staff, "leave")] == [rejected]
    seen(conn, login, "leave")
    assert items(conn, org.staff, "leave") == []


def test_updates_end_after_thirty_days(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    review(conn, org.head, case, "reject", 1, "時間不符")
    assert len(updates(conn, org.staff, "corrections")) == 1
    returned_long_ago(conn, case)
    assert updates(conn, org.staff, "corrections") == []


def test_colleagues_answers_are_told(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    me, cover, third = org.staff, org.other, ward.person()
    day, later = today() + timedelta(days=2), today() + timedelta(days=5)
    ward.day_shift(me, day)
    ward.preset(cover, day, "OFF")
    case = whole(conn, me, day, substitutes=covers((day, cover)))["caseId"]
    leave(conn, cover, "swapConfirm", caseId=case)
    assert told(conn, me, "leave") == [("leave", "confirmed", None, org.name(org.head), None)]
    [update] = updates(conn, me, "leave")
    assert (update["path"], update["details"]["type"]) == (f"/leave?case={case}", "personal")
    assert not {"applicant", "employeeNo", "unit", "status", "blockReason", "caseId"} & set(update["details"])

    ward.day_shift(me, later)
    ward.day_shift(third, later)
    swap = swap_submit(conn, me, later, third, later)["caseId"]
    assert "error" not in leave(conn, third, "swapDecline", caseId=swap, reason="當天有事")
    # Newest first; the colleagues are told nothing of what they did.
    assert told(conn, me, "leave")[0] == ("shift_swap", "declined", None, None, "當天有事")
    assert len(updates(conn, me, "leave")) == 2
    assert updates(conn, cover, "leave") == [] == updates(conn, third, "leave")


def test_leave_given_back_overtime_and_its_correction_are_told(isolated_db):
    conn = isolated_db
    org = Org(conn)
    me = org.staff
    day = today() + timedelta(days=2)
    org.ward.day_shift(me, day)
    case = whole(conn, me, day)["caseId"]
    approve_all(conn, org, case)
    assert told(conn, me, "leave") == [("leave", "approved", None, None, None)]
    back = cancel(conn, me, case)["caseId"]
    approve_all(conn, org, back)
    # The leave given back whole is over; its 銷假 is what was decided.
    assert told(conn, me, "leave") == [("leave_cancel", "approved", None, None, None)]

    worked = last_month_day(12)
    overtime = extra.overtime(conn, me, at(worked, 9), at(worked, 12), status="submitted")
    conn.execute("""
        INSERT INTO hr.approval_case_event(case_id, action, actor_id, reason) VALUES (%s, 'reject', %s, '未事先告知')
    """, (overtime, org.head))
    conn.execute("UPDATE hr.approval_case SET status = 'rejected', closed_at = statement_timestamp() WHERE case_id = %s",
                 (overtime,))
    assert told(conn, me, "overtime") == [("overtime", "rejected", None, None, "未事先告知")]
    assert updates(conn, me, "overtime")[0]["path"] == f"/overtime?case={overtime}"

    done = extra.overtime(conn, me, at(worked, 14), at(worked, 16))
    fixed = extra.overtime_fix(conn, me, done, in_at=at(worked, 14), out_at=at(worked, 16))
    conn.execute("INSERT INTO hr.approval_case_event(case_id, action, actor_id) VALUES (%s, 'effective', %s)",
                 (fixed, org.head))
    [update] = updates(conn, me, "corrections")
    assert (update["of"], update["state"], update["path"]) == (
        "overtime_correction", "approved", f"/corrections?case={fixed}")
    assert when(update["details"]["overtime"]["startsAt"]) == at(worked, 14)


def test_profile_changes_are_told_to_the_person(isolated_db):
    conn = isolated_db
    org = profile.Org(conn)
    login = org.login(org.staff)
    case = profile.submit(conn, login, "contact", profile.contact(mobilePhone="0912345678"))["caseId"]
    profile.decide(conn, org.chief, case, "return", "請填市話")
    # Returned, it already waits on them.
    assert items(conn, org.staff, "profile") == [{"section": "contact", "caseId": case, "reason": "請填市話"}]
    again = profile.submit(conn, login, "contact", profile.contact(mobilePhone="0912345678"), previousCaseId=case)["caseId"]
    profile.decide(conn, org.chief, again, "approve")
    assert told(conn, org.staff, "profile") == [("profile_change", "approved", None, None, None)]
    [update] = updates(conn, org.staff, "profile")
    assert (update["path"], update["details"]["section"], counts(conn, own=org.staff)["profile"]) == ("/profile", "contact", 1)
    seen(conn, login, "profile")
    assert items(conn, org.staff, "profile") == []


# --- 班表 --------------------------------------------------------------------------------------------------------------

def sent_by_both(conn, unit, first, second):
    assert save_off_day(conn, first, unit, first, 0)["revision"] == 1
    assert save_off_day(conn, second, unit, second, 1)["revision"] == 2
    return [int(submit_person(conn, person, unit, person, 2)["submissionId"]) for person in (first, second)]


def test_personal_rosters_are_told_when_the_unit_is_sent_and_in_force(org):
    conn, _, unit, hospital, acting, manager, first, second, _ = org
    login = sign_in(conn, first)
    sent_by_both(conn, unit, first, second)
    assert updates(conn, first, "roster") == []
    case = int(aggregate(conn, manager, unit)["caseId"])
    assert told(conn, first, "roster") == [("roster_member", "sent", None, None, None)]
    [update] = updates(conn, first, "roster")
    assert (update["path"], update["details"], update["page"], update["caseId"]) == (
        f"/roster?month=2026-12&unit={unit}&person={first}", {"month": "2026-12", "unitId": unit}, "roster", None)
    before = counts(conn, second)["roster"]
    # The manager who sent it did that themself.
    assert updates(conn, manager, "roster") == []
    seen(conn, login, "roster")
    assert updates(conn, first, "roster") == []

    step = request(conn, acting, "reviewCase", caseId=case)["position"]
    assert not request(conn, acting, "approve", caseId=case, position=step, hospitalAction="approve")["effective"]
    # A step of the unit's roster is the manager's news, on 主管簽核.
    assert updates(conn, first, "roster") == []
    [unit_update] = updates(conn, manager, "roster")
    assert (unit_update["page"], unit_update["of"], unit_update["state"], unit_update["next"], unit_update["path"],
            unit_update["details"]) == (
        "approvals", "roster_unit", "progress", "Test vice president", f"/approvals?month=2026-12&case={case}",
        {"month": "2026-12", "units": ["Test roster group"]})
    mine = counts(conn, manager)
    assert mine["approvals"] == 1 and "approvals" not in counts(conn, own=manager)
    assert mine["roster"] == len(items(conn, manager, "roster")) - 1

    step = request(conn, hospital, "reviewCase", caseId=case)["position"]
    assert request(conn, hospital, "approve", caseId=case, position=step)["effective"]
    assert told(conn, first, "roster") == [("roster_member", "effective", None, None, None)]
    # Sent and in force since the page was opened is one item.
    assert counts(conn, second)["roster"] == before
    assert told(conn, manager, "roster") == [("roster_unit", "effective", None, None, None)]
    seen(conn, sign_in(conn, manager), "approvals")
    assert updates(conn, manager, "roster") == [] and counts(conn, manager)["approvals"] == 0


def test_returned_rosters_are_told_to_the_manager_and_wait_on_the_members(org):
    conn, _, unit, _, acting, manager, first, second, _ = org
    sent_by_both(conn, unit, first, second)
    case = int(aggregate(conn, manager, unit)["caseId"])
    step = request(conn, acting, "reviewCase", caseId=case)["position"]
    assert "error" not in request(conn, acting, "return", caseId=case, position=step, reason="請核對")
    assert told(conn, manager, "roster") == [("roster_unit", "returned", None, None, "請核對")]
    # On the member's card the returned roster waits already, unless its month is no longer listed there.
    waiting = [item for item in items(conn, first, "roster") if item.get("status") == "returned"]
    assert len(waiting) + len(updates(conn, first, "roster")) == 1
    [row] = news(conn, first)
    assert (row[4]["details"]["state"], "reason" in row[4]["details"]) == ("returned", False)

    # Sent again, neither hears of the one before.
    revision = conn.execute("""
        SELECT revision FROM hr.roster_version WHERE department_id = %s AND month_start = %s AND status = 'draft'
    """, (unit, MONTH)).fetchone()[0]
    for person in (first, second):
        sent = submit_person(conn, person, unit, person, revision)
        assert "submissionId" in sent, sent
    assert updates(conn, first, "roster") == []
    aggregate(conn, manager, unit)
    assert updates(conn, manager, "roster") == []


# --- The page was opened ------------------------------------------------------------------------------------------------

def test_seen_follows_the_sign_in_and_only_moves_forward(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = sign_in(conn, org.staff)
    assert seen(conn, token_hash(), "leave") == {"status": 401, "error": "請重新登入。"}
    for feature in ("calendar", "admin/email-log", "", None):
        assert seen(conn, login, feature)["status"] == 400
    assert conn.execute("SELECT hr.my_attention_seen(%s, 'leave', NULL)", (login,)).fetchone()[0]["status"] == 400

    def at_least():
        return conn.execute("SELECT seen_at, seen_at <= clock_timestamp() FROM hr.home_feature_seen WHERE employee_id = %s",
                            (org.staff,)).fetchall()

    now = conn.execute("SELECT clock_timestamp()").fetchone()[0]
    seen(conn, login, "leave", now + timedelta(days=9))
    [(first, past)] = at_least()
    assert past and first >= now
    seen(conn, login, "leave", now - timedelta(days=9))
    assert at_least() == [(first, True)]


def test_the_switched_person_is_listed_too(isolated_db):
    conn = isolated_db
    org = Org(conn)
    case = open_case(conn, org.staff)
    review(conn, org.head, case, "approve", 1)
    login = sign_in(conn, make_admin(conn))
    token, _ = start(conn, login, org.staff)
    listed = switch_request(conn, login, token, "homeAttentionItems", card="corrections")
    assert listed == {"items": items(conn, org.staff, "corrections")}
    assert switch_request(conn, login, token, "homeAttention") == counts(conn, personal=org.staff)


# --- Email ------------------------------------------------------------------------------------------------------------

def test_progress_is_emailed_once_a_step_without_the_reason(isolated_db):
    conn = isolated_db
    org = Org(conn)
    mail = give_email(conn, org.staff)
    case, other = open_case(conn, org.staff), open_case(conn, org.staff)
    review(conn, org.head, case, "approve", 1)
    [(key, recipient, _, case_id, item)] = news(conn, org.staff)
    assert (recipient, case_id, item["kind"], item["path"], item["applicant"], key) == (
        org.staff, case, "progress", f"/corrections?case={case}", org.name(org.staff), item["key"])
    assert {name: item["details"][name] for name in ("of", "state", "step", "next")} == {
        "of": "punch_correction", "state": "progress", "step": 1, "next": org.name(org.chief)}
    review(conn, org.head, other, "return", 1, "請附上說明")
    message = message_to(begin(conn), mail)
    assert {i["details"]["state"] for i in message["items"]} == {"progress", "returned"}
    assert all("reason" not in i["details"] and "請附上說明" not in str(i) for i in message["items"])
    finish(conn, begin(conn)["runId"], [])
    conn.execute("UPDATE hr.email_message SET status = 'sent', sent_at = clock_timestamp() WHERE message_id = %s",
                 (int(message["messageId"]),))
    assert message_to(begin(conn), mail) is None
    # The next decision is a new item; seeing it on the home page does not hold the email back.
    review(conn, org.chief, case, "approve", 2, hospital_action="notify")
    seen(conn, sign_in(conn, org.staff), "corrections")
    result = begin(conn)
    message = message_to(result, mail)
    assert [i["details"]["state"] for i in message["items"]] == ["approved"]
    finish(conn, result["runId"], [outcome(message)])
    assert message_to(begin(conn), mail) is None


def test_only_the_latest_of_several_steps_is_emailed(isolated_db):
    conn = isolated_db
    org = Org(conn)
    mail = give_email(conn, org.staff)
    case = open_case(conn, org.staff)
    review(conn, org.head, case, "approve", 1)
    review(conn, org.chief, case, "approve", 2, hospital_action="notify")
    assert [i["details"]["state"] for i in message_to(begin(conn), mail)["items"]] == ["approved"]


def test_without_an_address_news_is_neither_kept_nor_missed(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = admin_login(conn)
    case = open_case(conn, org.staff)
    review(conn, org.head, case, "reject", 1, "時間不符")
    begin(conn)
    assert conn.execute("SELECT count(*) FROM hr.email_notification WHERE recipient_id = %s", (org.staff,)).fetchone() == (0,)
    assert [p for p in email_log(conn, login)["missing"] if p["employeeId"] == org.staff] == []
    # An address given within three days still gets it; after that it is old news.
    mail = give_email(conn, org.staff)
    assert len(news(conn, org.staff)) == 1
    conn.execute("UPDATE hr.approval_case_event SET created_at = created_at - interval '73 hours' WHERE case_id = %s", (case,))
    assert news(conn, org.staff) == [] and message_to(begin(conn), mail) is None


def test_initialization_does_not_email_profile_news_again(isolated_db):
    conn = isolated_db
    org = profile.Org(conn)
    mail = give_email(conn, org.staff)
    case = profile.submit(conn, org.login(org.staff), "contact", profile.contact(mobilePhone="0912345678"))["caseId"]
    profile.decide(conn, org.chief, case, "return", "請填市話")
    result = begin(conn)
    finish(conn, result["runId"], [outcome(message) for message in result["messages"]])
    assert message_to(result, mail)
    login = sign_in(conn, make_admin(conn))
    preview = initialize(conn, login)["counts"]
    assert initialize(conn, login, preview)["counts"] == preview
    assert len(news(conn, org.staff)) == 1 and message_to(begin(conn), mail) is None


# --- Entry points -------------------------------------------------------------------------------------------------------

def test_functions_are_private(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p CROSS JOIN pg_roles AS r
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname IN ('approval_updates', 'my_attention_seen')
          AND r.rolname = ANY(%s)
        GROUP BY p.proname, p.prosecdef, p.proowner ORDER BY p.proname
    """, (list(WEB_ROLES),)).fetchall() == [
        ("approval_updates", False, "hr", []), ("my_attention_seen", True, "hr", ["hr_web_pilot"] if pilot else [])]
