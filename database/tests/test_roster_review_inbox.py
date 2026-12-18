"""主管簽核's 班表 tab lists roster work as cases across every month: waiting, notices and what was handled lately."""

from datetime import date

from test_admin_identity_switch import login, start, switch_request
from test_roster_aggregation import org, request  # noqa: F401 (org is a fixture)
from test_roster_review_waiting import submit_off_day, waiting


DECEMBER = date(2026, 12, 1)
JANUARY = date(2027, 1, 1)


def inbox(conn, actor):
    return request(conn, actor, "reviewInbox")


def waiting_total(conn, actor):
    return sum(count for _, count in waiting(conn, actor))


def send(conn, manager, unit, month):
    return request(conn, manager, "aggregate", scope="unit", unitId=unit, month=month)["caseId"]


def test_inbox_matches_waiting_counts(org):
    conn, _, pediatrics, hospital, acting, manager, first, second, _ = org
    assert inbox(conn, manager) == {"waiting": [], "notices": [], "recent": []}

    submit_off_day(conn, pediatrics, first, DECEMBER)
    submit_off_day(conn, pediatrics, second, JANUARY)
    listed = inbox(conn, manager)["waiting"]
    assert [(item["kind"], item["unitId"], item["month"], item["batchSize"]) for item in listed] == [
        ("unit", pediatrics, "2026-12", 1), ("unit", pediatrics, "2027-01", 1)]
    assert listed[0]["since"] < listed[1]["since"]
    assert len(listed) == waiting_total(conn, manager)

    december = send(conn, manager, pediatrics, "2026-12")
    assert [item["month"] for item in inbox(conn, manager)["waiting"]] == ["2027-01"]
    upper = inbox(conn, acting)["waiting"]
    assert [(item["kind"], item["caseId"], item["sourceUnits"]) for item in upper] == [
        ("case", december, ["Test roster group"])]
    assert len(upper) == waiting_total(conn, acting) == 1
    assert [(item["caseId"], item["lastAction"]) for item in inbox(conn, manager)["recent"]] == [(december, "submit")]

    request(conn, acting, "approve", caseId=december, position=2, hospitalAction="notify")
    assert inbox(conn, acting)["waiting"] == [] and waiting_total(conn, acting) == 0
    assert [(item["caseId"], item["lastAction"], item["status"]) for item in inbox(conn, acting)["recent"]] == [
        (december, "approve", "effective")]
    notices = inbox(conn, hospital)
    assert [(item["caseId"], item["notice"]) for item in notices["notices"]] == [(december, True)]
    assert notices["waiting"] == [] and waiting_total(conn, hospital) == 0


def test_returned_case_opens_for_returner_only(org):
    conn, _, pediatrics, hospital, acting, manager, first, second, _ = org
    submit_off_day(conn, pediatrics, first, DECEMBER)
    case = send(conn, manager, pediatrics, "2026-12")
    assert "error" not in request(conn, acting, "return", caseId=case, position=2, reason="請修正")
    recent = inbox(conn, acting)["recent"]
    assert [(item["caseId"], item["lastAction"], item["status"]) for item in recent] == [(case, "return", "returned")]
    assert request(conn, acting, "reviewCase", caseId=case)["caseId"] == case
    assert request(conn, second, "reviewCase", caseId=case)["status"] in (403, 404)
    assert request(conn, hospital, "reviewCase", caseId=case)["status"] in (403, 404)


def test_old_notices_and_actions_leave_the_list(org):
    conn, _, pediatrics, hospital, acting, manager, first, _, _ = org
    submit_off_day(conn, pediatrics, first, DECEMBER)
    case = send(conn, manager, pediatrics, "2026-12")
    request(conn, acting, "approve", caseId=case, position=2, hospitalAction="notify")
    conn.execute("UPDATE hr.roster_approval_event SET created_at = created_at - interval '31 days' WHERE case_id = %s",
                 (int(case),))
    assert inbox(conn, hospital)["notices"] == []
    assert inbox(conn, acting)["recent"] == [] and inbox(conn, manager)["recent"] == []
    assert request(conn, hospital, "reviewCase", caseId=case)["caseId"] == case


def test_switched_person_reads_their_inbox(org):
    conn, _, pediatrics, _, _, manager, first, _, admin = org
    submit_off_day(conn, pediatrics, first, DECEMBER)
    admin_login = login(conn, admin)
    token, _ = start(conn, admin_login, manager)
    assert switch_request(conn, admin_login, token, "reviewInbox") == inbox(conn, manager)
    assert len(inbox(conn, manager)["waiting"]) == 1


def test_inbox_is_read_only_through_the_request(org):
    conn = org[0]
    acl = conn.execute("""SELECT proacl IS NOT NULL, coalesce((SELECT array_agg(a.grantee::regrole::text ORDER BY 1)
        FROM aclexplode(p.proacl) AS a WHERE a.grantee <> p.proowner), '{}')
      FROM pg_proc AS p WHERE p.oid = 'hr.roster_review_inbox(integer)'::regprocedure""").fetchone()
    assert acl == (True, [])


def test_case_roster_opens_first_on_a_connection(org):
    conn, _, pediatrics, _, acting, manager, first, _, _ = org
    submit_off_day(conn, pediatrics, first, DECEMBER)
    case = send(conn, manager, pediatrics, "2026-12")
    # A case page reads its roster without having read the unit's month on the same connection first.
    month = request(conn, acting, "reviewMonth", unitId=pediatrics, month="2026-12", caseId=case)
    assert month["caseId"] == case and month["assignedCaseId"] is None and month["stage"] is None
    assert [person["employeeId"] for person in month["people"] if person["status"] == "submitted"] == [first]
