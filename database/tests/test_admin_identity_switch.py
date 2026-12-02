"""Check delegated roster actions with unbound targets and a real administrator session."""

from hashlib import sha256
from uuid import uuid4

from psycopg.types.json import Jsonb

from test_roster_aggregation import MONTH, org, request, save_off_day, submit_person


def new_hash():
    return sha256(uuid4().bytes).digest()


def login(conn, employee):
    binding = conn.execute("""INSERT INTO hr.employee_line_binding(employee_id,provider_id,line_user_id)
      VALUES (%s,'roster-switch-fixture',%s) RETURNING binding_id""", (employee, uuid4().hex)).fetchone()[0]
    token = new_hash()
    conn.execute("""INSERT INTO hr.line_login_session(token_hash,created_at,expires_at,binding_id)
      VALUES (%s,clock_timestamp()-interval '5 minutes',clock_timestamp()+interval '20 minutes',%s)""", (token, binding))
    return token


def switch_request(conn, login_hash, token, action, **fields):
    return conn.execute("SELECT hr.admin_identity_switch_request(%s,%s,%s,25,false)",
                        (login_hash, token, Jsonb({"action": action, **fields}))).fetchone()[0]


def start(conn, login_hash, employee):
    token = new_hash()
    result = switch_request(conn, login_hash, token, "start", employeeId=employee)
    assert result["person"]["employeeId"] == employee
    return token, result["switchId"]


def save(conn, login_hash, token, key, unit, employee, revision, *, kind="off"):
    return switch_request(conn, login_hash, token, "saveDraft", switchId=key, unitId=unit, employeeId=employee,
                          month="2026-12", revision=revision, dates=["2026-12-01"], kind=kind,
                          code="R" if kind else None, starts=[], ends=[])


def test_unbound_person_and_supervisors_complete_an_audited_roster_workflow(org):
    conn, rehab, unit, hospital, acting, manager, first, second, admin = org
    admin_login = login(conn, admin)
    assert conn.execute("SELECT count(*) FROM hr.employee_line_binding WHERE employee_id IN (%s,%s,%s,%s)",
                        (first, manager, acting, hospital)).fetchone() == (0,)
    targets = switch_request(conn, admin_login, None, "targets")["people"]
    assert any(person["employeeId"] == manager and person["canReview"] for person in targets)

    token, key = start(conn, admin_login, first)
    assert not switch_request(conn, admin_login, token, "reviewAccess")["canOpen"]
    workspace = switch_request(conn, admin_login, token, "workspace", unitId=unit)
    assert workspace["viewerId"] == first
    assert [person["employeeId"] for person in workspace["people"]] == [first]
    assert save(conn, admin_login, token, key, unit, second, 0)["status"] == 403
    assert save(conn, admin_login, token, "99999999", unit, first, 0)["status"] == 409
    assert save(conn, admin_login, token, key, unit, first, 0)["revision"] == 1
    preview = switch_request(conn, admin_login, token, "draft", unitId=unit, month="2026-12")
    assert preview["revision"] == 1 and preview["days"][0]["employeeId"] == first
    assert save(conn, admin_login, token, key, unit, first, 1, kind=None)["revision"] == 2
    assert save(conn, admin_login, token, key, unit, first, 2)["revision"] == 3
    personal = switch_request(conn, admin_login, token, "memberSubmit", switchId=key,
                              unitId=unit, employeeId=first, month="2026-12", revision=3)["submissionId"]

    for revision, employee in enumerate((second, acting), start=3):
        assert save_off_day(conn, employee, unit, employee, revision)["revision"] == revision + 1
        assert submit_person(conn, employee, unit, employee, revision + 1)["submissionId"]

    manager_token, manager_key = start(conn, admin_login, manager)
    assert switch_request(conn, admin_login, token, "status")["status"] == 409
    assert switch_request(conn, admin_login, manager_token, "reviewAccess")["canOpen"]
    lower = switch_request(conn, admin_login, manager_token, "aggregate", switchId=manager_key,
                           scope="unit", unitId=unit, month="2026-12")["caseId"]
    acting_token, acting_key = start(conn, admin_login, acting)
    assert request(conn, hospital, "reviewCase", caseId=lower)["status"] == 404
    upper = switch_request(conn, admin_login, acting_token, "approve", switchId=acting_key,
                           caseId=lower, position=2, hospitalAction="approve")["caseId"]
    hospital_token, hospital_key = start(conn, admin_login, hospital)
    pending = switch_request(conn, admin_login, hospital_token, "reviewCase", caseId=upper)
    assert pending["canReview"]
    assert switch_request(conn, admin_login, hospital_token, "approve", switchId=hospital_key,
                          caseId=upper, position=pending["position"], reason="Fixture sign-off")["effective"]
    detail = request(conn, hospital, "reviewCase", caseId=upper)
    assert any(event["action"] == "approve" and event["operatorNo"] == "RA-ADMIN" and
               event["actor"] == "Test vice president" for event in detail["events"])
    audit = conn.execute("""SELECT sw.operator_employee_id,sw.target_employee_id,a.action,a.affected_dates,a.case_id
      FROM hr.admin_identity_switch_action AS a JOIN hr.admin_identity_switch AS sw USING(switch_id)
      ORDER BY a.action_id""").fetchall()
    assert [row[:3] for row in audit] == [(admin, first, "saveDraft"), (admin, first, "deleteDraft"),
        (admin, first, "saveDraft"), (admin, first, "memberSubmit"), (admin, manager, "aggregate"),
        (admin, acting, "approve"), (admin, hospital, "approve")]
    assert audit[1][3] == [MONTH] and str(audit[-1][4]) == upper
    assert conn.execute("""SELECT a.member_submission_id::text FROM hr.roster_member_submission_event AS e
      JOIN hr.admin_identity_switch_action AS a ON a.action_id=e.identity_switch_action_id
      WHERE e.submission_id=%s""", (personal,)).fetchone() == (personal,)


def test_switch_cannot_be_reused_by_another_session_or_after_revocation(org):
    conn, _, unit, _, _, manager, first, second, admin = org
    admin_login = login(conn, admin)
    ordinary_login = login(conn, second)
    assert switch_request(conn, ordinary_login, new_hash(), "start", employeeId=manager)["status"] == 403
    assert switch_request(conn, new_hash(), new_hash(), "start", employeeId=manager)["status"] == 401
    token, key = start(conn, admin_login, first)
    same_employee = conn.execute("SELECT binding_id FROM hr.line_login_session WHERE token_hash=%s", (admin_login,)).fetchone()[0]
    other_admin_session = new_hash()
    conn.execute("""INSERT INTO hr.line_login_session(token_hash,created_at,expires_at,binding_id)
      VALUES (%s,clock_timestamp(),clock_timestamp()+interval '20 minutes',%s)""", (other_admin_session, same_employee))
    assert switch_request(conn, other_admin_session, token, "status")["status"] == 409
    assert switch_request(conn, admin_login, None, "stop")["ended"]
    assert save(conn, admin_login, token, key, unit, first, 0)["status"] == 409
    new_token, new_key = start(conn, admin_login, first)
    conn.execute("UPDATE hr.system_admin_grant SET revoked_at=clock_timestamp(),revoked_by=session_user WHERE employee_id=%s", (admin,))
    assert save(conn, admin_login, new_token, new_key, unit, first, 0)["status"] == 403
    assert switch_request(conn, admin_login, None, "stop")["ended"]
    assert conn.execute("SELECT count(*) FROM hr.admin_identity_switch_action").fetchone() == (0,)


def test_combined_submission_keeps_the_actual_operator_on_all_events(org):
    conn, _, _, hospital, _, _, _, _, admin = org
    conn.execute("UPDATE hr.employee SET department_id=1 WHERE employee_id=%s", (hospital,))
    assert save_off_day(conn, hospital, 1, hospital, 0)["revision"] == 1
    assert submit_person(conn, hospital, 1, hospital, 1)["submissionId"]
    login_hash = login(conn, admin)
    token, key = start(conn, login_hash, hospital)
    stage = switch_request(conn, login_hash, token, "reviewMonth", unitId=1, month="2026-12")["stage"]
    result = switch_request(conn, login_hash, token, "aggregate", switchId=key, scope="unit",
                            unitId=1, month="2026-12", batchKey=stage["batchKey"], approveOnSubmit=True)
    assert result["effective"]
    events = request(conn, hospital, "reviewCase", caseId=result["caseId"])["events"]
    assert [event["action"] for event in events] == ["submit", "approve", "effective"]
    assert all(event["actorId"] == hospital and event["operatorId"] == admin for event in events)
    assert conn.execute("""SELECT count(*),count(DISTINCT identity_switch_action_id) FROM hr.roster_approval_event
      WHERE case_id=%s AND identity_switch_action_id IS NOT NULL""", (result["caseId"],)).fetchone() == (3, 1)
