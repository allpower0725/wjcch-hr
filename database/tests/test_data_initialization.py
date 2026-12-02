"""Verify roster initialization with synthetic data inside a rolled-back test transaction."""

from psycopg.types.json import Jsonb

from test_admin_identity_switch import login, new_hash, start, switch_request
from test_roster_aggregation import MONTH, aggregate, org, save_off_day, submit_person


def initialize(conn, token, expected=None):
    return conn.execute("SELECT hr.admin_initialize_roster(%s, %s::jsonb)",
                        (token, Jsonb(expected) if expected is not None else None)).fetchone()[0]


def test_roster_initialization_is_scoped_and_allows_new_submissions(org):
    conn, _, unit, _, _, manager, first, _, admin = org
    admin_login = login(conn, admin)
    employee_login = login(conn, first)
    assert initialize(conn, new_hash())["status"] == 401
    assert initialize(conn, employee_login)["status"] == 403

    assert conn.execute("""SELECT hr.roster_draft_save(%s, %s, %s, %s, 0, ARRAY[%s::date],
      'work', ARRAY[480,790], ARRAY[720,1030], 'A', NULL, false)""",
                        (first, unit, first, MONTH, MONTH)).fetchone()[0]["revision"] == 1
    switch_token, switch_id = start(conn, admin_login, first)
    submitted = switch_request(conn, admin_login, switch_token, "memberSubmit", switchId=switch_id,
                               unitId=unit, month="2026-12", employeeId=first, revision=1)
    assert "submissionId" in submitted, submitted
    submission = submitted["submissionId"]
    case = aggregate(conn, manager, unit)["caseId"]

    preview = initialize(conn, admin_login)["counts"]
    assert len(preview) == 10 and preview["roster_shift_segment"] >= 2
    assert preview["roster_approval_case_member"] >= 1
    assert initialize(conn, employee_login, preview)["status"] == 403
    stale = initialize(conn, admin_login, {**preview, "roster_version": 0})
    assert stale["status"] == 409 and stale["counts"] == preview

    excluded = conn.execute("""SELECT (SELECT count(*) FROM hr.roster_shift_type),
      (SELECT count(*) FROM hr.roster_shift_type_version), (SELECT count(*) FROM hr.roster_shift_type_segment),
      (SELECT count(*) FROM hr.approval_policy), (SELECT count(*) FROM hr.employee),
      (SELECT count(*) FROM hr.admin_identity_switch), (SELECT count(*) FROM hr.admin_identity_switch_action)""").fetchone()
    assert initialize(conn, admin_login, preview)["counts"] == preview
    assert initialize(conn, admin_login)["counts"] == dict.fromkeys(preview, 0)
    assert conn.execute("""SELECT (SELECT count(*) FROM hr.roster_shift_type),
      (SELECT count(*) FROM hr.roster_shift_type_version), (SELECT count(*) FROM hr.roster_shift_type_segment),
      (SELECT count(*) FROM hr.approval_policy), (SELECT count(*) FROM hr.employee),
      (SELECT count(*) FROM hr.admin_identity_switch), (SELECT count(*) FROM hr.admin_identity_switch_action)""").fetchone() == excluded

    assert save_off_day(conn, first, unit, first, 0)["revision"] == 1
    assert int(submit_person(conn, first, unit, first, 1)["submissionId"]) > int(submission)
    assert int(aggregate(conn, manager, unit)["caseId"]) > int(case)

    conn.execute("UPDATE hr.system_admin_grant SET revoked_at=clock_timestamp(), revoked_by=session_user WHERE employee_id=%s", (admin,))
    assert initialize(conn, admin_login, preview)["status"] == 403
