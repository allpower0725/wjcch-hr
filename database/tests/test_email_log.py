"""發信紀錄: what a system administrator sees of the hourly email, with synthetic cases in wjcch_db_test."""

from psycopg.types.json import Jsonb

from test_email_notifications import address, begin, finish, give_email, message_to, outcome
from test_employee_maintenance import WEB_ROLES, department, employee, isolated_db, make_admin, sign_in, token_hash  # noqa: F401
from test_punch_corrections import Org, open_case, review


def email_log(conn, login, part="all", status="all", before=None, **extra):
    return conn.execute("SELECT hr.admin_email_log(%s, %s)", (login, Jsonb(
        {"part": part, "status": status, "before": before, **extra}))).fetchone()[0]


def raw_log(conn, login, value):
    return conn.execute("SELECT hr.admin_email_log(%s, %s)", (login, value)).fetchone()[0]


def admin_login(conn):
    return sign_in(conn, make_admin(conn))


def mine(log, person):
    return [message for message in log["messages"] if message["recipient"]["employeeId"] == person]


def test_email_log_requires_system_admin(isolated_db):
    conn = isolated_db
    person = employee(conn, department(conn, None))
    assert email_log(conn, token_hash()) == {"status": 401, "error": "請重新登入。"}
    assert email_log(conn, sign_in(conn, person)) == {"status": 403, "error": "此功能限系統管理者使用。"}
    login = admin_login(conn)
    refused = {"status": 400, "error": "請重新選擇篩選條件。"}
    for value in (None, Jsonb([]), Jsonb("all"), Jsonb({"status": "all"}), Jsonb({"part": "all"}),
                  Jsonb({"part": "every", "status": "all"}), Jsonb({"part": "all", "status": "sending"}),
                  Jsonb({"part": "all", "status": "all", "before": 5}),
                  Jsonb({"part": "all", "status": "all", "before": "5a"}),
                  Jsonb({"part": "all", "status": "all", "before": "1234567890123456789"})):
        assert raw_log(conn, login, value) == refused
    assert set(email_log(conn, login)) == {"checkedAt", "today", "runs", "messages", "nextCursor", "missing"}
    assert set(email_log(conn, login, part="messages")) == {"messages", "nextCursor"}


def test_email_log_lists_runs_messages_and_items(isolated_db):
    conn = isolated_db
    org = Org(conn)
    admin = make_admin(conn)
    login = sign_in(conn, admin)
    mail = give_email(conn, org.head)
    case = open_case(conn, org.staff)
    before = email_log(conn, login)["today"]
    run = begin(conn, login)
    message = message_to(run, mail)
    finish(conn, run["runId"], [outcome(message)])
    log = email_log(conn, login)
    assert log["today"] == {"sent": before["sent"] + 1, "failed": before["failed"]}
    latest = log["runs"][0]
    employee_no, name = conn.execute("SELECT employee_no, name FROM hr.employee WHERE employee_id = %s", (admin,)).fetchone()
    assert (latest["runId"], latest["trigger"], latest["operator"], latest["found"], latest["sent"], latest["failed"],
            latest["failure"], latest["finishedAt"] is not None) == (
        run["runId"], "manual", {"employeeNo": employee_no, "name": name}, run["found"], 1, 0, None, True)
    [shown] = mine(log, org.head)
    unit = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (org.unit,)).fetchone()[0]
    assert (shown["messageId"], shown["runId"], shown["status"], shown["address"], shown["subject"], shown["error"],
            shown["attempts"], shown["sentAt"] is not None, shown["recipient"]["name"], shown["recipient"]["unit"]) == (
        message["messageId"], run["runId"], "sent", mail, "主旨", None, 0, True, org.name(org.head), unit)
    assert [item["key"] for item in shown["items"]] == [f"case:{case}:1"]
    assert mine(email_log(conn, login, part="messages", status="sent"), org.head) == [shown]
    assert mine(email_log(conn, login, part="messages", status="failed"), org.head) == []

    # A scheduled run that Gmail refused shows its reason and no operator.
    reason = "Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD（EAUTH）"
    failed = begin(conn, failure=reason)
    latest = email_log(conn, login)["runs"][0]
    assert (latest["runId"], latest["trigger"], latest["operator"], latest["failure"]) == (
        failed["runId"], "schedule", None, reason)


def test_email_log_keeps_24_runs_newest_first(isolated_db):
    conn = isolated_db
    login = admin_login(conn)
    runs = [begin(conn, failure=f"失敗 {n}")["runId"] for n in range(26)]
    assert [run["runId"] for run in email_log(conn, login)["runs"]] == runs[::-1][:24]


def test_email_log_pages_messages_newest_first(isolated_db):
    conn = isolated_db
    login = admin_login(conn)
    person = employee(conn, department(conn, None))
    run = conn.execute("INSERT INTO hr.email_run(trigger) VALUES ('schedule') RETURNING run_id").fetchone()[0]
    ids = [conn.execute("""
        INSERT INTO hr.email_message(run_id, recipient_id, address, status, error)
        VALUES (%s, %s, %s, %s, %s) RETURNING message_id::text
    """, (run, person, address(), "failed" if n % 2 else "sending", "寄送失敗" if n % 2 else None)).fetchone()[0]
        for n in range(52)]
    newest = ids[::-1]
    first = email_log(conn, login, part="messages")
    assert [m["messageId"] for m in mine(first, person)] == newest[:50]
    assert first["nextCursor"] == newest[49]
    rest = email_log(conn, login, part="messages", before=first["nextCursor"])
    assert [m["messageId"] for m in mine(rest, person)] == newest[50:]
    assert rest["nextCursor"] is None
    failed = email_log(conn, login, part="messages", status="failed")
    assert [m["messageId"] for m in mine(failed, person)] == [i for n, i in enumerate(ids) if n % 2][::-1]
    assert failed["nextCursor"] is None
    # Messages with no item linked, as these, show none.
    assert {(m["attempts"], tuple(m["items"])) for m in mine(first, person)} == {(None, ())}


def test_email_log_follows_retries(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = admin_login(conn)
    mail = give_email(conn, org.head)
    case = open_case(conn, org.staff)
    sent = []
    for _ in range(3):
        run = begin(conn)
        message = message_to(run, mail)
        finish(conn, run["runId"], [outcome(message, ok=False)])
        sent.append(message["messageId"])
    shown = {m["messageId"]: m for m in mine(email_log(conn, login), org.head)}
    # Each try moved the item on, so the first two failed messages hold none; the last holds it after three failures.
    assert [(shown[m]["status"], shown[m]["attempts"], len(shown[m]["items"])) for m in sent] == [
        ("failed", None, 0), ("failed", None, 0), ("failed", 3, 1)]
    assert shown[sent[2]]["items"][0]["key"] == f"case:{case}:1"
    assert shown[sent[2]]["error"] == "收件地址無效（EENVELOPE）"
    log = email_log(conn, login)
    assert log["today"]["failed"] >= 3


def test_email_log_lists_people_without_email(isolated_db):
    conn = isolated_db
    org = Org(conn)
    login = admin_login(conn)
    give_email(conn, org.head, " ")
    first = open_case(conn, org.staff)
    open_case(conn, org.other)
    employee_no = conn.execute("SELECT employee_no FROM hr.employee WHERE employee_id = %s", (org.head,)).fetchone()[0]
    unit = conn.execute("SELECT name FROM hr.department WHERE department_id = %s", (org.unit,)).fetchone()[0]
    missing = [p for p in email_log(conn, login)["missing"] if p["employeeId"] == org.head]
    assert missing == [{"employeeId": org.head, "employeeNo": employee_no, "name": org.name(org.head), "unit": unit,
                        "items": 2}]
    review(conn, org.head, first, "approve", 1)
    assert [p["items"] for p in email_log(conn, login)["missing"] if p["employeeId"] == org.head] == [1]
    give_email(conn, org.head)
    assert [p for p in email_log(conn, login)["missing"] if p["employeeId"] == org.head] == []


def test_email_log_is_a_read_only_server_entry_point(isolated_db):
    conn = isolated_db
    pilot = conn.execute("SELECT count(*) FROM pg_roles WHERE rolname = 'hr_web_pilot'").fetchone()[0] == 1
    assert conn.execute("""
        SELECT p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner),
          coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
            FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE')), '{}'::text[]),
          has_function_privilege('public', p.oid, 'EXECUTE')
        FROM pg_proc AS p LEFT JOIN pg_roles AS r ON r.rolname = ANY(%s)
        WHERE p.oid = 'hr.admin_email_log(bytea, jsonb)'::regprocedure
        GROUP BY p.oid, p.prosecdef, p.provolatile, p.proowner
    """, (list(WEB_ROLES),)).fetchone() == (True, "s", "hr", ["hr_web_pilot"] if pilot else [], False)
