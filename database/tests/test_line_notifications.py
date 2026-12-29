"""Claim what is to be told in LINE and record what LINE did, with synthetic units and cases in wjcch_db_test."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from psycopg.types.json import Jsonb

import test_email_notifications as email
from test_employee_maintenance import (
    WEB_ROLES, assign, connection, department, employee, hospital, isolated_db, make_admin, sign_in, token_hash,
)
from test_punch_corrections import Org, open_case, review
from test_roster_aggregation import org, save_off_day, submit_person  # noqa: F401 (org is a fixture)


def bind(conn, person):
    line = f"U{uuid4().hex}"
    conn.execute("""
        INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id) VALUES (%s, 'line-fixture', %s)
    """, (person, line))
    return line


def begin(conn, *people, trigger="action", failure=None):
    """A check that may tell only these people; nobody named means everyone."""
    numbers = [row[0] for row in conn.execute("SELECT employee_no FROM hr.employee WHERE employee_id = ANY(%s)",
                                              (list(people),)).fetchall()] if people else None
    return conn.execute("SELECT hr.line_dispatch_begin(%s, %s::text[], %s)", (trigger, numbers, failure)).fetchone()[0]


def finish(conn, result, outcome="sent", **extra):
    results = [{"messageId": m["messageId"], "outcome": outcome, "headline": "摘要", **extra} for m in result["messages"]]
    return conn.execute("SELECT hr.line_dispatch_finish(%s, %s)", (int(result["runId"]), Jsonb(results))).fetchone()[0]


def told(result):
    return {m["to"]: [item["key"] for item in m["items"]] for m in result["messages"]}


def notification(conn, person, key):
    return conn.execute("SELECT status, attempts FROM hr.line_notification WHERE recipient_id = %s AND event_key = %s",
                        (person, key)).fetchone()


def head_waiting(conn):
    org = Org(conn)
    return org, bind(conn, org.head), f"case:{open_case(conn, org.staff)}:1"


def runs(conn):
    return conn.execute("SELECT count(*) FROM hr.line_run").fetchone()[0]


def test_an_item_goes_to_a_person_once_whatever_the_emails_do(isolated_db):
    conn = isolated_db
    org, line, key = head_waiting(conn)
    mail = email.give_email(conn, org.head)
    result = begin(conn, org.head)
    assert told(result) == {line: [key]} and result["found"] == 1
    summary = finish(conn, result, requestId="req-1")
    assert (summary["sent"], summary["failed"], summary["unreachable"], summary["failure"]) == (1, 0, 0, None)
    assert notification(conn, org.head, key) == ("sent", 0)
    assert conn.execute("""
        SELECT status, headline, request_id, error, sent_at IS NOT NULL FROM hr.line_message WHERE run_id = %s
    """, (int(result["runId"]),)).fetchone() == ("sent", "摘要", "req-1", None, True)
    # The email of the same item still goes out, and nothing is left for LINE.
    assert [item["key"] for item in email.message_to(email.begin(conn), mail)["items"]] == [key]
    before = runs(conn)
    for trigger in ("action", "schedule"):
        assert begin(conn, org.head, trigger=trigger) == {"runId": None, "found": 0, "failure": None, "messages": []}
    assert runs(conn) == before
    # A result reported twice changes nothing.
    assert finish(conn, result, "failed", error="x") == summary
    # The LINE id is not kept with the message.
    assert line not in str(conn.execute("SELECT to_jsonb(m) FROM hr.line_message AS m WHERE run_id = %s",
                                        (int(result["runId"]),)).fetchone())


def test_only_the_people_named_are_told(isolated_db):
    conn = isolated_db
    org, line, key = head_waiting(conn)
    assert begin(conn, org.other)["messages"] == []
    assert conn.execute("SELECT hr.line_dispatch_begin('action', '{}', NULL)").fetchone()[0]["messages"] == []
    assert notification(conn, org.head, key) is None
    assert told(begin(conn))[line] == [key]


def test_the_sender_hears_of_the_decision_and_the_next_manager_of_the_request(isolated_db):
    conn = isolated_db
    org = Org(conn)
    staff, chief = bind(conn, org.staff), bind(conn, org.chief)
    case = open_case(conn, org.staff)
    assert begin(conn, org.staff, org.chief)["messages"] == []
    review(conn, org.head, case, "approve", 1)
    result = begin(conn, org.staff, org.chief)
    assert set(told(result)) == {staff, chief}
    assert told(result)[chief] == [f"case:{case}:2"]


def test_a_failure_is_tried_again_by_the_schedule_three_times(isolated_db):
    conn = isolated_db
    org, line, key = head_waiting(conn)
    finish(conn, begin(conn, org.head), "failed", error="LINE 拒絕了這則訊息（400）")
    assert notification(conn, org.head, key) == ("failed", 1)
    assert begin(conn, org.head)["messages"] == []
    for attempt in (2, 3):
        finish(conn, begin(conn, org.head, trigger="schedule"), "failed")
        assert notification(conn, org.head, key) == ("failed", attempt)
    assert begin(conn, org.head, trigger="schedule")["messages"] == []


def test_putting_off_costs_no_attempt(isolated_db):
    conn = isolated_db
    org, line, key = head_waiting(conn)
    finish(conn, begin(conn, org.head), "postponed", error="本月 LINE 訊息額度已用完")
    assert notification(conn, org.head, key) == ("failed", 0)
    assert told(begin(conn, org.head, trigger="schedule")) == {line: [key]}


def test_someone_out_of_reach_is_told_once_they_can_be(isolated_db):
    conn = isolated_db
    org = Org(conn)
    key = f"case:{open_case(conn, org.staff)}:1"
    # Not bound yet: noted, and sent by the first check after binding.
    assert begin(conn, org.head) == {"runId": None, "found": 0, "failure": None, "messages": []}
    assert notification(conn, org.head, key) == ("unreachable", 0)
    line = bind(conn, org.head)
    result = begin(conn, org.head)
    assert told(result) == {line: [key]}
    # Not a friend: asked again by the schedule, a few hours later at the soonest.
    assert finish(conn, result, "unreachable", error="未加官方帳號為好友，或已封鎖")["unreachable"] == 1
    assert notification(conn, org.head, key) == ("unreachable", 0)
    assert begin(conn, org.head, trigger="schedule")["messages"] == []
    conn.execute("UPDATE hr.line_notification SET updated_at = updated_at - interval '6 hours' WHERE recipient_id = %s", (org.head,))
    assert begin(conn, org.head)["messages"] == []
    assert told(begin(conn, org.head, trigger="schedule")) == {line: [key]}


def test_a_unit_roster_to_send_waits_for_the_schedule(org):  # noqa: F811
    conn, _, unit, _, _, manager, first, second, _ = org
    line = bind(conn, manager)
    for revision, person in enumerate((first, second)):
        save_off_day(conn, person, unit, person, revision)
        submit_person(conn, person, unit, person, revision + 1)
    assert begin(conn, manager)["messages"] == []
    [keys] = told(begin(conn, manager, trigger="schedule")).values()
    assert len(keys) == 2 and all(key.startswith("roster_submission:") for key in keys)
    assert conn.execute("SELECT count(*) FROM hr.line_message WHERE recipient_id = %s", (manager,)).fetchone()[0] == 1
    assert line


def test_a_check_that_cannot_run_is_noted_once_an_hour(isolated_db):
    conn = isolated_db
    org, _, key = head_waiting(conn)
    before = runs(conn)
    first = begin(conn, org.head, failure="本月 LINE 訊息額度已用完")
    assert (first["failure"], first["messages"]) == ("本月 LINE 訊息額度已用完", [])
    assert begin(conn, org.head, failure="本月 LINE 訊息額度已用完")["runId"] == first["runId"]
    assert begin(conn, org.head, failure="無法連線到 LINE")["runId"] != first["runId"]
    assert runs(conn) == before + 2
    assert notification(conn, org.head, key) is None


def test_a_message_without_a_result_counts_as_failed(isolated_db):
    conn = isolated_db
    org, line, key = head_waiting(conn)
    result = begin(conn, org.head)
    assert begin(conn, org.head, trigger="schedule")["messages"] == []
    conn.execute("UPDATE hr.line_message SET created_at = created_at - interval '31 minutes' WHERE run_id = %s", (int(result["runId"]),))
    assert told(begin(conn, org.head, trigger="schedule")) == {line: [key]}
    assert notification(conn, org.head, key) == ("queued", 1)


def test_bad_input_is_refused(isolated_db):
    conn = isolated_db
    assert begin(conn, trigger="manual")["status"] == 400
    for results in ({}, [{"messageId": "1", "outcome": "maybe"}], [{"messageId": "x", "outcome": "sent"}]):
        assert conn.execute("SELECT hr.line_dispatch_finish(1, %s)", (Jsonb(results),)).fetchone()[0]["status"] == 400
    assert conn.execute("SELECT hr.line_dispatch_finish(999999999, '[]')").fetchone()[0]["status"] == 404


def test_two_checks_at_once_claim_once(isolated_db):
    conn = isolated_db
    new_hospital = conn.execute("SELECT NOT EXISTS (SELECT 1 FROM hr.department WHERE department_id = 1)").fetchone()[0]
    hospital(conn)
    unit = department(conn, 1)
    executive, head, staff = employee(conn, 1), employee(conn, unit), employee(conn, unit)
    people = [executive, head, staff]
    assign(conn, 1, executive, "deputy")
    assign(conn, unit, head)
    line = bind(conn, head)
    case = open_case(conn, staff)
    conn.commit()
    barrier = Barrier(2)

    def run(_):
        with connection("test") as worker:
            worker.execute("SET LOCAL statement_timeout = '10s'")
            barrier.wait()
            result = begin(worker, head)
            worker.commit()
            return result

    results = []
    try:
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(run, range(2)))
        assert sorted(len(result["messages"]) for result in results) == [0, 1]
        assert [told(result) for result in results if result["messages"]] == [{line: [f"case:{case}:1"]}]
    finally:
        conn.rollback()
        conn.execute("DELETE FROM hr.line_notification WHERE recipient_id = ANY(%s)", (people,))
        conn.execute("DELETE FROM hr.line_message WHERE recipient_id = ANY(%s)", (people,))
        conn.execute("DELETE FROM hr.line_run WHERE run_id = ANY(%s)", ([int(r["runId"]) for r in results if r["runId"]],))
        email.drop_people(conn, people, [unit] + ([1] if new_hospital else []))
        conn.commit()


def test_the_samples_go_to_the_administrator_signed_in(isolated_db):
    conn = isolated_db
    recipient = lambda login: conn.execute("SELECT hr.line_test_recipient(%s)", (login,)).fetchone()[0]  # noqa: E731
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    assert recipient(login) == {"to": conn.execute("SELECT line_user_id FROM hr.employee_line_binding WHERE employee_id = %s",
                                                   (admin,)).fetchone()[0]}
    assert recipient(sign_in(conn, Org(conn).staff))["status"] == 403
    assert recipient(token_hash())["status"] == 401


def test_only_the_web_server_reaches_them_through_the_functions(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    names = ["line_dispatch_begin", "line_dispatch_finish", "line_test_recipient"]
    assert conn.execute("""
        SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner), has_function_privilege('public', p.oid, 'EXECUTE'),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[])
        FROM pg_proc AS p LEFT JOIN pg_roles AS r ON r.rolname = ANY(%s)
        WHERE p.pronamespace = 'hr'::regnamespace AND p.proname = ANY(%s) GROUP BY p.oid ORDER BY p.proname
    """, (list(WEB_ROLES), names)).fetchall() == [(name, True, "hr", False, ["hr_web_pilot"] if pilot else []) for name in names]
    tables = ["line_message", "line_notification", "line_run"]
    assert conn.execute("""
        SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner),
          count(*) FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
        FROM pg_class AS c LEFT JOIN pg_roles AS r ON r.rolname = ANY(%s)
        WHERE c.relnamespace = 'hr'::regnamespace AND c.relname = ANY(%s) GROUP BY c.oid ORDER BY c.relname
    """, (list(WEB_ROLES), tables)).fetchall() == [(name, True, "hr", 0) for name in tables]
