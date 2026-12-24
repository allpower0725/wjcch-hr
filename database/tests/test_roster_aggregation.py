"""Exercise individual submission and manager aggregation in the isolated HR database."""

from datetime import date
import os
from pathlib import Path
import sys

from psycopg.types.json import Jsonb
import pytest


ROOT = Path(os.environ.get("HR_WORKSPACE", "/workspace"))
sys.path.insert(0, str(ROOT / "database/tools"))
from personnel import connection


MONTH = date(2026, 12, 1)


def request(conn, actor, action, **fields):
    return conn.execute(
        "SELECT hr.roster_approval_request(%s, %s, 25)",
        (actor, Jsonb({"action": action, **fields})),
    ).fetchone()[0]


def save_off_day(conn, actor, unit, employee, revision):
    return conn.execute(
        """SELECT hr.roster_draft_save(%s, %s, %s, %s, %s, ARRAY[%s::date],
          'off', '{}'::integer[], '{}'::integer[], 'R', NULL, false)""",
        (actor, unit, employee, MONTH, revision, MONTH),
    ).fetchone()[0]


def submit_person(conn, actor, unit, employee, revision):
    return request(conn, actor, "memberSubmit", unitId=unit, employeeId=employee,
                   month=MONTH.strftime("%Y-%m"), revision=revision)


def aggregate(conn, actor, unit, decision=None):
    fields = {} if decision is None else {"hospitalAction": decision}
    return request(conn, actor, "aggregate", scope="unit", unitId=unit, month=MONTH.strftime("%Y-%m"), **fields)


def member(conn, actor, unit, employee):
    state = request(conn, actor, "state", unitId=unit, month=MONTH.strftime("%Y-%m"))
    return state["members"][str(employee)]


@pytest.fixture
def org():
    if os.environ.get("HR_INTEGRATION") != "1":
        pytest.skip("Explicit isolated PostgreSQL opt-in required")
    with connection("test") as conn:
        assert conn.info.dbname == "wjcch_db_test"
        with conn.transaction(force_rollback=True):
            conn.execute("""INSERT INTO hr.department(department_id, name) OVERRIDING SYSTEM VALUE
              VALUES (1, 'Test hospital for roster aggregation') ON CONFLICT (department_id) DO NOTHING""")

            def unit(name, parent):
                return conn.execute(
                    "INSERT INTO hr.department(name, parent_id) VALUES (%s, %s) RETURNING department_id",
                    (name, parent),
                ).fetchone()[0]

            def person(code, name, department):
                return conn.execute(
                    """INSERT INTO hr.employee(employee_no, name, department_id, hire_date)
                      VALUES (%s, %s, %s, '2000-01-01') RETURNING employee_id""",
                    (code, name, department),
                ).fetchone()[0]

            rehab = unit("Test department without direct staff", 1)
            pediatrics = unit("Test roster group", rehab)
            outside = unit("Test administrative account", None)
            hospital = person("RA-ROOT", "Test vice president", outside)
            acting = person("RA-ACT", "Test acting supervisor", pediatrics)
            manager = person("RA-HEAD", "Test group head", outside)
            first = person("RA-FIRST", "Test first employee", pediatrics)
            second = person("RA-SECOND", "Test second employee", pediatrics)
            admin = person("RA-ADMIN", "Test administrator", outside)
            conn.execute("""INSERT INTO hr.department_manager(department_id, employee_id, role, start_date)
                VALUES (1, %s, 'head', '2000-01-01'), (%s, %s, 'acting', '2000-01-01'),
                  (%s, %s, 'acting', '2000-01-01')""", (hospital, rehab, acting, pediatrics, manager))
            conn.execute("INSERT INTO hr.system_admin_grant(employee_id, source) VALUES (%s, 'maintenance')", (admin,))
            yield conn, rehab, pediatrics, hospital, acting, manager, first, second, admin


@pytest.mark.parametrize("hospital_action", ["approve", "notify"])
def test_unit_submissions_follow_independent_route(org, hospital_action):
    conn, rehab, pediatrics, hospital, acting, manager, first, second, admin = org

    conn.execute("""INSERT INTO hr.approval_policy(department_id,case_type,hospital_role,updated_by)
      VALUES (%s,'roster','deputy',%s)""", (pediatrics, admin))
    assert save_off_day(conn, admin, pediatrics, first, 0)["status"] == 403
    assert save_off_day(conn, acting, pediatrics, first, 0)["status"] == 403
    assert save_off_day(conn, first, pediatrics, first, 0)["revision"] == 1
    assert submit_person(conn, second, pediatrics, first, 1)["status"] == 403
    first_id = submit_person(conn, first, pediatrics, first, 1)["submissionId"]
    assert not member(conn, first, pediatrics, first)["canEdit"]
    assert member(conn, second, pediatrics, second)["canEdit"]
    assert save_off_day(conn, manager, pediatrics, first, 1)["status"] == 409
    assert request(conn, manager, "reviewMonth", unitId=pediatrics, month="2026-12")["stage"]["batchSize"] == 1

    assert save_off_day(conn, manager, pediatrics, second, 1)["revision"] == 2
    second_id = submit_person(conn, manager, pediatrics, second, 2)["submissionId"]
    assert conn.execute("SELECT submitted_by FROM hr.roster_member_submission WHERE submission_id = %s", (second_id,)).fetchone() == (manager,)
    assert submit_person(conn, first, pediatrics, first, 1)["submissionId"] == first_id
    assert request(conn, second, "memberWithdraw", submissionId=second_id)["submissionId"] == second_id
    assert member(conn, second, pediatrics, second)["canEdit"]
    assert submit_person(conn, second, pediatrics, second, 2)["submissionId"] != second_id
    assert save_off_day(conn, acting, pediatrics, acting, 2)["revision"] == 3
    assert submit_person(conn, acting, pediatrics, acting, 3)["submissionId"]

    route = member(conn, first, pediatrics, first)["steps"]
    assert [step["employee"] for step in route] == ["Test group head", "Test acting supervisor", "Test vice president"]
    assert route[-1]["action"] == "decide"
    assert aggregate(conn, acting, rehab, hospital_action)["status"] == 409
    assert request(conn, manager, "aggregate", unitId=pediatrics, month="2026-12")["status"] == 409
    stage = request(conn, manager, "reviewMonth", unitId=pediatrics, month="2026-12")["stage"]
    assert not stage["canApproveOnSubmit"]
    assert request(conn, manager, "aggregate", scope="unit", unitId=pediatrics, month="2026-12",
                   batchKey=stage["batchKey"], approveOnSubmit=True)["status"] == 409
    lower = aggregate(conn, manager, pediatrics)["caseId"]
    assert request(conn, first, "memberWithdraw", submissionId=first_id)["status"] == 409
    assert request(conn, hospital, "approve", caseId=lower, position=2).get("status") in (403, 409)
    assert aggregate(conn, acting, rehab).get("status") in (409, 422)
    pending = request(conn, acting, "reviewCase", caseId=lower)
    assert pending["canReview"] and pending["needsHospitalAction"]
    assert request(conn, acting, "approve", caseId=lower, position=pending["position"])["status"] == 422
    assert request(conn, acting, "approve", caseId=lower, position=pending["position"],
                   hospitalAction=hospital_action)["effective"] == (hospital_action == "notify")
    child_case = request(conn, manager, "detail", caseId=lower)
    assert child_case["steps"][1]["status"] == "approved"
    assert child_case["steps"][-1]["employee"] == "Test vice president"
    assert not any(card["caseId"] == lower for card in request(conn, acting, "queue", month="2026-12")["cards"])
    # The draft people worked in stays, emptied, for whoever has not sent.
    versions = """SELECT status FROM hr.roster_version AS v WHERE department_id IN (%s, %s) AND month_start = %s
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = v.version_id) ORDER BY department_id"""
    if hospital_action == "approve":
        assert conn.execute(versions, (pediatrics, rehab, MONTH)).fetchall() == [("submitted",)]
        case = request(conn, hospital, "detail", caseId=lower)
        active = next(step for step in case["steps"] if step["status"] == "waiting")
        assert request(conn, hospital, "approve", caseId=lower, position=active["position"])["effective"]

    assert conn.execute(versions, (pediatrics, rehab, MONTH)).fetchall() == [("effective",)]
    assert member(conn, first, pediatrics, first)["status"] == "effective"
    assert conn.execute("""SELECT count(*) FROM hr.roster_approval_event
      WHERE case_id = %s AND action = 'notify'""", (lower,)).fetchone() == (int(hospital_action == "notify"),)


def test_batches_keep_drafts_and_merge_only_after_approval(org):
    conn, _, unit, hospital, reviewer, manager, first, second, _ = org
    month = MONTH.strftime("%Y-%m")

    def overview(actor=manager, case_id=None):
        return request(conn, actor, "reviewMonth", unitId=unit, month=month, caseId=case_id)

    def draft():
        return conn.execute("SELECT revision,days FROM hr.roster_workspace_draft(%s,%s,%s)",
                            (unit, MONTH, Jsonb([{"employeeId": employee} for employee in (first, second, reviewer)]))).fetchone()

    def send(key):
        return request(conn, manager, "aggregate", scope="unit", unitId=unit, month=month, batchKey=key)

    def effective_people():
        return conn.execute("""SELECT d.employee_id,count(s.segment_no) FROM hr.roster_day AS d
            JOIN hr.roster_version AS v USING(version_id) LEFT JOIN LATERAL hr.roster_day_segments(d) AS s ON true
            WHERE v.department_id=%s AND v.month_start=%s AND v.status='effective'
            GROUP BY d.employee_id ORDER BY d.employee_id""", (unit, MONTH)).fetchall()

    first_save = conn.execute("""SELECT hr.roster_draft_save(%s,%s,%s,%s,0,ARRAY[%s::date],
        'work',ARRAY[480,780],ARRAY[720,1020],'A',NULL,false)""", (first, unit, first, MONTH, MONTH)).fetchone()[0]
    assert first_save["revision"] == 1
    second_save = save_off_day(conn, second, unit, second, 1)
    first_submission = submit_person(conn, first, unit, first, second_save["revision"])["submissionId"]
    first_stage = overview()["stage"]
    assert first_stage["canSubmit"] and first_stage["batchSize"] == 1
    first_case = send(first_stage["batchKey"])["caseId"]
    assert overview(reviewer, first_case)["people"][0]["employeeId"] == first
    assert len(overview(reviewer, first_case)["people"]) == 1
    assert request(conn, first, "memberWithdraw", submissionId=first_submission)["status"] == 409
    assert not overview()["stage"]["canSubmit"] and effective_people() == []
    revision, days = draft()
    assert {day["employeeId"] for day in days} == {first, second}
    assert member(conn, second, unit, second)["canEdit"]
    revised = save_off_day(conn, reviewer, unit, reviewer, revision)["revision"]
    assert submit_person(conn, second, unit, second, revised)["submissionId"]
    assert send(first_stage["batchKey"])["status"] == 409
    assert request(conn, reviewer, "approve", caseId=first_case, position=2, hospitalAction="notify")["effective"]
    assert effective_people() == [(first, 2)]

    second_stage = overview()["stage"]
    assert second_stage["canSubmit"] and second_stage["batchSize"] == 1
    assert send(first_stage["batchKey"])["status"] == 409
    second_case = send(second_stage["batchKey"])["caseId"]
    assert effective_people() == [(first, 2)]
    assert request(conn, manager, "withdraw", caseId=second_case)["caseId"] == second_case
    assert overview()["stage"]["canSubmit"]
    second_case = send(overview()["stage"]["batchKey"])["caseId"]
    assert request(conn, reviewer, "return", caseId=second_case, position=2, reason="請核對")["caseId"] == second_case
    assert member(conn, first, unit, first)["status"] == "effective"
    # The unit's roster is back with the sender; its people need not send theirs again.
    assert member(conn, second, unit, second)["status"] == "submitted"
    assert not member(conn, second, unit, second)["canWithdraw"]
    assert effective_people() == [(first, 2)]
    revision, days = draft()
    assert {day["employeeId"] for day in days} == {first, second, reviewer}
    returned = overview()["stage"]
    assert returned["status"] == "returned" and returned["canSubmit"]
    final_case = send(returned["batchKey"])["caseId"]
    assert not request(conn, reviewer, "approve", caseId=final_case, position=2, hospitalAction="approve")["effective"]
    assert request(conn, hospital, "approve", caseId=final_case, position=3)["effective"]
    assert effective_people() == [(first, 2), (second, 0)]
    assert conn.execute("""SELECT count(DISTINCT d.shift_type_version_id),count(s.roster_day_id)
        FROM hr.roster_day AS d JOIN hr.roster_version AS v USING(version_id)
        LEFT JOIN hr.roster_shift_segment AS s USING(roster_day_id)
        WHERE v.department_id=%s AND d.employee_id=%s AND d.shift_code='A'""", (unit, first)).fetchone() == (1, 0)
    assert not overview()["stage"]["canSubmit"]
    assert member(conn, first, unit, first)["steps"][-1]["status"] == "approved"
    assert member(conn, reviewer, unit, reviewer)["canEdit"]
    assert overview(hospital, first_case)["people"][0]["employeeId"] == first
    # Each case is the whole unit's roster.
    assert {person["employeeId"] for person in overview(hospital, final_case)["people"]} == {first, second}


def test_new_tables_require_server_entry_points(org):
    conn, *_ = org
    for relation in ("roster_member_submission", "roster_member_submission_event", "roster_approval_case_member"):
        assert conn.execute("SELECT relrowsecurity FROM pg_class WHERE oid = %s::regclass", (f"hr.{relation}",)).fetchone() == (True,)
        assert not conn.execute("SELECT has_table_privilege('hr_collector', %s, 'SELECT,INSERT,UPDATE,DELETE')", (f"hr.{relation}",)).fetchone()[0]


@pytest.mark.parametrize("hospital_action", ["approve", "notify"])
def test_unit_stage_shows_the_recipient_used_at_submission(org, hospital_action):
    conn, _, _, hospital, _, manager, _, _, admin = org
    unit = conn.execute("""INSERT INTO hr.department(name,parent_id) VALUES ('Test hospital recipient unit',1)
        RETURNING department_id""").fetchone()[0]
    title = conn.execute("INSERT INTO hr.job_title(name) VALUES ('Test hospital vice president') RETURNING job_title_id").fetchone()[0]
    employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
        VALUES ('RA-PREVIEW','Test roster member',%s,'2000-01-01') RETURNING employee_id""", (unit,)).fetchone()[0]
    deputy = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,job_title_id,hire_date)
        VALUES ('RA-DEPUTY','Test designated deputy',1,%s,'2000-01-01') RETURNING employee_id""", (title,)).fetchone()[0]
    conn.execute("""INSERT INTO hr.department_manager(department_id,employee_id,role,start_date)
        VALUES (%s,%s,'acting','2000-01-01'),(1,%s,'deputy','2000-01-01')""", (unit, manager, deputy))

    def review(actor):
        return request(conn, actor, "reviewMonth", unitId=unit, month=MONTH.strftime("%Y-%m"))

    assert save_off_day(conn, employee, unit, employee, 0)["revision"] == 1
    assert review(manager)["stage"]["hospitalRecipient"] is None
    assert submit_person(conn, employee, unit, employee, 1)["submissionId"]
    unassigned = review(manager)["stage"]
    assert unassigned["canSubmit"] and unassigned["needsHospitalAction"]
    assert unassigned["hospitalRecipient"] is None
    assert review(hospital)["stage"] is None

    conn.execute("""INSERT INTO hr.approval_policy(department_id,case_type,hospital_role,updated_by)
        VALUES (%s,'roster','deputy',%s)""", (unit, admin))
    recipient = review(manager)["stage"]["hospitalRecipient"]
    assert recipient == {"employee": "Test designated deputy", "title": "Test hospital vice president"}
    receipt = aggregate(conn, manager, unit, hospital_action)
    assert receipt["effective"] == (hospital_action == "notify")
    steps = request(conn, manager, "reviewCase", caseId=receipt["caseId"])["steps"]
    terminal = next(step for step in steps if 1 in step["departmentIds"])
    assert terminal["action"] == hospital_action
    assert {key: terminal[key] for key in recipient} == recipient


def test_return_reopens_only_the_selected_person(org):
    conn, _, pediatrics, _, acting, manager, first, second, _ = org
    assert save_off_day(conn, first, pediatrics, first, 0)["revision"] == 1
    assert save_off_day(conn, second, pediatrics, second, 1)["revision"] == 2
    first_id = submit_person(conn, first, pediatrics, first, 2)["submissionId"]
    second_id = submit_person(conn, second, pediatrics, second, 2)["submissionId"]
    reason = "Please correct the selected day"
    assert request(conn, acting, "returnMember", submissionId=first_id, reason=reason)["status"] in (403, 404)
    assert request(conn, manager, "returnMember", submissionId=first_id, reason=reason)["submissionId"] == first_id
    reopened = member(conn, first, pediatrics, first)
    assert reopened["status"] == "returned"
    assert reopened["reason"] == reason
    assert reopened["canEdit"]
    untouched = member(conn, second, pediatrics, second)
    assert untouched["submissionId"] == second_id
    assert not untouched["canEdit"]
    assert save_off_day(conn, first, pediatrics, first, 2)["revision"] == 3
    assert submit_person(conn, first, pediatrics, first, 3)["submissionId"] != first_id


def test_no_lower_supervisor_requires_hospital_approval(org):
    conn, _, _, hospital, _, _, _, _, admin = org
    unit = conn.execute("INSERT INTO hr.department(name, parent_id) VALUES ('Test managerless surgery', 1) RETURNING department_id").fetchone()[0]
    employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
        VALUES ('RA-DIRECT','Test surgery employee',%s,'2000-01-01') RETURNING employee_id""", (unit,)).fetchone()[0]
    assert save_off_day(conn, hospital, unit, employee, 0)["status"] == 403
    assert save_off_day(conn, employee, unit, employee, 0)["revision"] == 1
    assert submit_person(conn, employee, unit, employee, 1)["submissionId"]
    route = member(conn, employee, unit, employee)["steps"]
    assert len(route) == 1
    assert route[0]["employee"] == "Test vice president"
    assert route[0]["action"] == "approve"
    assert aggregate(conn, admin, unit)["status"] == 403
    assert aggregate(conn, hospital, unit, "notify")["status"] == 422
    receipt = aggregate(conn, hospital, unit)
    assert not receipt["effective"]
    assert request(conn, hospital, "approve", caseId=receipt["caseId"], position=1)["effective"]
    assert member(conn, employee, unit, employee)["status"] == "effective"


@pytest.mark.parametrize("unit_is_hospital", [True, False])
def test_hospital_signer_can_submit_and_approve_same_batch(org, unit_is_hospital):
    conn, _, _, hospital, _, _, _, _, admin = org
    if unit_is_hospital:
        unit = 1
        employee = hospital
        conn.execute("UPDATE hr.employee SET department_id=1 WHERE employee_id=%s", (hospital,))
    else:
        unit = conn.execute("INSERT INTO hr.department(name,parent_id) VALUES ('Test directly overseen unit',1) RETURNING department_id").fetchone()[0]
        employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
          VALUES ('RA-COMB','Test directly overseen staff',%s,'2000-01-01') RETURNING employee_id""", (unit,)).fetchone()[0]
    assert save_off_day(conn, employee, unit, employee, 0)["revision"] == 1
    assert submit_person(conn, employee, unit, employee, 1)["submissionId"]
    stage = request(conn, hospital, "reviewMonth", unitId=unit, month="2026-12")["stage"]
    assert stage["canSubmit"] and stage["canApproveOnSubmit"]
    fields = dict(scope="unit", unitId=unit, month="2026-12", approveOnSubmit=True)
    assert request(conn, hospital, "aggregate", **fields)["status"] == 409
    assert request(conn, hospital, "aggregate", **fields, batchKey="0"*32)["status"] == 409
    assert request(conn, admin, "aggregate", **fields, batchKey=stage["batchKey"])["status"] == 403
    fields["batchKey"] = stage["batchKey"]
    result = request(conn, hospital, "aggregate", **fields, reason="Fixture simultaneous sign-off")
    assert result["effective"]
    detail = request(conn, hospital, "reviewCase", caseId=result["caseId"])
    assert detail["status"] == "effective" and len(detail["steps"]) == 1
    assert detail["steps"][0]["status"] == "approved"
    events = detail["events"]
    assert [event["action"] for event in events] == ["submit", "approve", "effective"]
    assert events[0]["at"] == events[1]["at"]
    assert all(event["actorId"] == hospital for event in events)
    assert events[1]["reason"] == "Fixture simultaneous sign-off"
    assert request(conn, hospital, "aggregate", **fields)["status"] == 409
    assert conn.execute("""SELECT count(*) FROM hr.roster_approval_case AS c JOIN hr.roster_version AS v USING(version_id)
      WHERE v.department_id=%s AND v.month_start=%s""", (unit, MONTH)).fetchone() == (1,)


def test_changed_assignment_cannot_capture_the_same_submission_twice(org):
    conn, rehab, pediatrics, _, acting, manager, first, second, _ = org
    submissions = []
    for revision, employee in enumerate((first, second, acting)):
        assert save_off_day(conn, employee, pediatrics, employee, revision)["revision"] == revision + 1
        submissions.append(submit_person(conn, employee, pediatrics, employee, revision + 1)["submissionId"])

    assert aggregate(conn, manager, pediatrics)["caseId"]
    conn.execute("""UPDATE hr.department_manager SET end_date = (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date - 1
        WHERE department_id = %s AND employee_id = %s""", (pediatrics, manager))
    assert aggregate(conn, acting, pediatrics, "notify")["status"] == 409
    assert conn.execute("SELECT DISTINCT status FROM hr.roster_member_submission WHERE submission_id = ANY(%s::bigint[])", (submissions,)).fetchall() == [("replaced",)]
    assert conn.execute("""SELECT count(*), count(DISTINCT m.employee_id) FROM hr.roster_approval_case_member AS link
        JOIN hr.roster_member_submission AS m USING(submission_id) WHERE m.department_id = %s""", (pediatrics,)).fetchone() == (3, 3)


def test_root_cannot_return_a_submission_from_an_unassigned_hierarchy(org):
    conn, _, _, hospital, _, _, _, _, _ = org
    unit = conn.execute("INSERT INTO hr.department(name) VALUES ('Test unconnected unit') RETURNING department_id").fetchone()[0]
    employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
        VALUES ('RA-ORPHAN','Test unassigned employee',%s,'2000-01-01') RETURNING employee_id""", (unit,)).fetchone()[0]
    assert save_off_day(conn, employee, unit, employee, 0)["revision"] == 1
    submission = submit_person(conn, employee, unit, employee, 1)["submissionId"]
    assert request(conn, hospital, "returnMember", submissionId=submission, reason="Try unauthorized return")["status"] in (403, 404)
    assert member(conn, employee, unit, employee)["status"] == "submitted"


def test_hospital_return_reopens_only_the_selected_unit(org):
    conn, rehab, pediatrics, hospital, acting, manager, first, second, _ = org
    for revision, employee in enumerate((first, second, acting)):
        assert save_off_day(conn, employee, pediatrics, employee, revision)["revision"] == revision + 1
        assert submit_person(conn, employee, pediatrics, employee, revision + 1)["submissionId"]
    sibling = conn.execute("INSERT INTO hr.department(name,parent_id) VALUES ('Test sibling',%s) RETURNING department_id",
                           (rehab,)).fetchone()[0]
    employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
      VALUES ('RA-SIBLING','Test sibling employee',%s,'2000-01-01') RETURNING employee_id""", (sibling,)).fetchone()[0]
    assert save_off_day(conn, employee, sibling, employee, 0)["revision"] == 1
    lower = aggregate(conn, manager, pediatrics)["caseId"]
    assert aggregate(conn, acting, sibling, "notify")["status"] == 409
    assert request(conn, acting, "approve", caseId=lower, position=2, hospitalAction="approve")["caseId"] == lower
    sibling_submission = submit_person(conn, employee, sibling, employee, 1)["submissionId"]
    assert aggregate(conn, acting, sibling, "notify")["effective"]
    assert request(conn, hospital, "queue", month="2027-01")["cards"] == []
    assert request(conn, hospital, "return", caseId=lower, position=3, reason="Please review the unit")["caseId"] == lower
    assert request(conn, manager, "detail", caseId=lower)["steps"][-1]["status"] == "returned"
    assert not member(conn, first, pediatrics, first)["canEdit"]
    sent = next(person for person in request(conn, manager, "reviewMonth", unitId=pediatrics, month="2026-12")["people"]
                if person["employeeId"] == first)
    assert request(conn, manager, "returnMember", submissionId=sent["returnSubmissionId"], reason="Please correct")["submissionId"]
    assert member(conn, first, pediatrics, first)["canEdit"]
    assert member(conn, first, pediatrics, first)["status"] == "returned"
    assert member(conn, employee, sibling, employee)["status"] == "effective"
    assert member(conn, employee, sibling, employee)["submissionId"] != sibling_submission


def test_review_lists_source_units_and_rejects_administrator_only_access(org):
    conn, _, _, hospital, _, _, first, _, admin = org
    ids = {}
    for suffix, title in (("PHARM", "Test Pharmacy"), ("SURG", "Test Surgery")):
        unit = conn.execute("INSERT INTO hr.department(name,parent_id) VALUES (%s,1) RETURNING department_id", (title,)).fetchone()[0]
        employee = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
          VALUES (%s,%s,%s,'2000-01-01') RETURNING employee_id""", (f"RV-{suffix}", title + " staff", unit)).fetchone()[0]
        ids[suffix] = unit, employee
        assert save_off_day(conn, employee, unit, employee, 0)["revision"] == 1

    for actor in (admin, first):
        assert request(conn, actor, "reviewAccess") == {"canOpen": False}
        assert request(conn, actor, "reviewUnits", month="2026-12")["units"] == []
        assert request(conn, actor, "reviewMonth", month="2026-12", unitId=ids["PHARM"][0])["status"] == 404

    assert request(conn, hospital, "reviewAccess") == {"canOpen": True}
    staffed = conn.execute("""SELECT DISTINCT d.department_id FROM hr.department AS d
        JOIN hr.employee AS e USING(department_id) WHERE d.is_active AND e.employment_status='active'""").fetchall()
    assert {u["id"] for u in request(conn, hospital, "reviewUnits", month="2026-12")["units"]} == {row[0] for row in staffed}
    assert request(conn, hospital, "reviewMonth", month="2026-12", unitId=1)["status"] == 404
    pharmacy, pharmacist = ids["PHARM"]
    preview = request(conn, hospital, "reviewMonth", month="2026-12", unitId=pharmacy)
    assert [(p["employeeId"], p["status"]) for p in preview["people"]] == [(pharmacist, "draft")]
    assert [(d["employeeId"], d["kind"]) for d in preview["days"]] == [(pharmacist, "off")]
    assert preview["stage"]["unitId"] == pharmacy
    assert preview["stage"]["total"] == 1
    assert not preview["stage"]["canSubmit"]
    assert submit_person(conn, pharmacist, pharmacy, pharmacist, 1)["submissionId"]

    preview = request(conn, hospital, "reviewMonth", month="2026-12", unitId=pharmacy)
    assert preview["stage"]["canSubmit"]
    assert preview["people"][0]["status"] == "submitted"
    assert preview["people"][0]["returnSubmissionId"]
    index = request(conn, hospital, "reviewUnits", month="2026-12")
    progress = {u["id"]: (u["status"], u["received"], u["total"]) for u in index["units"]
                if u["id"] in {p[0] for p in ids.values()}}
    assert progress == {pharmacy: ("ready", 1, 1), ids["SURG"][0]: ("draft", 0, 1)}
    case = aggregate(conn, hospital, pharmacy)["caseId"]
    assert request(conn, admin, "reviewCase", caseId=case)["status"] == 404
    assert request(conn, hospital, "reviewMonth", month="2026-12", unitId=1, caseId=case)["status"] == 404
    case_data = request(conn, hospital, "reviewCase", caseId=case)
    assert [u["id"] for u in case_data["units"]] == [pharmacy]
    frozen = request(conn, hospital, "reviewMonth", month="2026-12", unitId=pharmacy, caseId=case)
    assert frozen["people"][0]["status"] == "submitted" and "returnSubmissionId" not in frozen["people"][0]
    assert frozen["days"] == preview["days"] and frozen["stage"] is None


def test_acting_supervisor_sees_unit_when_assigned_case_reaches_their_stage(org):
    conn, rehab, pediatrics, hospital, acting, manager, first, second, _ = org
    assert request(conn, acting, "reviewAccess")["canOpen"]
    assert request(conn, acting, "reviewUnits", month="2026-12")["units"] == []
    assert request(conn, acting, "reviewMonth", unitId=pediatrics, month="2026-12")["status"] == 404
    for revision, employee in enumerate((first, second, acting)):
        assert save_off_day(conn, employee, pediatrics, employee, revision)["revision"] == revision + 1
        assert submit_person(conn, employee, pediatrics, employee, revision + 1)["submissionId"]
    overview = request(conn, hospital, "reviewMonth", unitId=pediatrics, month="2026-12")
    assert overview["stage"] is None and overview["assignedCaseId"] is None
    assert all("returnSubmissionId" not in person for person in overview["people"])
    assert aggregate(conn, hospital, pediatrics)["status"] == 403
    read_only = next(u for u in request(conn, hospital, "reviewUnits", month="2026-12")["units"]
                     if u["id"] == pediatrics)
    assert (read_only["status"], read_only["received"], read_only["total"]) == ("awaitingUnit", 3, 3)
    child = aggregate(conn, manager, pediatrics)["caseId"]
    assert request(conn, hospital, "reviewCase", caseId=child)["status"] == 404
    assert [u["id"] for u in request(conn, acting, "reviewUnits", month="2026-12")["units"]] == [pediatrics]
    selected = request(conn, acting, "reviewMonth", unitId=pediatrics, month="2026-12")
    assert selected["stage"] is None and selected["assignedCaseId"] == child
    assert len(selected["people"]) == 3 and len(selected["days"]) == 3
    final = request(conn, acting, "approve", caseId=child, position=2, hospitalAction="notify")["caseId"]
    hospital_review = request(conn, hospital, "reviewUnits", month="2026-12")
    assert next(u for u in hospital_review["units"] if u["id"] == pediatrics)["status"] == "effective"
    assert hospital_review["cards"][0]["caseId"] == final
    assert hospital_review["cards"][0]["notice"]
    assert request(conn, hospital, "reviewMonth", unitId=pediatrics, month="2026-12", caseId=final)["people"][0]["status"] == "effective"
    notice = request(conn, hospital, "reviewCase", caseId=final)
    assert notice["notice"] and not notice["canReview"]
