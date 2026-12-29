"""Verify the initialization of rosters, requests, approvals, 特休 opening balances and emails with synthetic data inside
a rolled-back test transaction."""

from datetime import timedelta

from psycopg.types.json import Jsonb

import test_line_notifications as line
import test_profile_changes as profile
from test_admin_identity_switch import login, new_hash, start, switch_request
from test_email_notifications import begin, due_keys, finish, give_email, message_to, outcome
from test_employee_maintenance import isolated_db, make_admin, sign_in
from test_leave_cancellation import cancel, covered
from test_leave_requests import balance, set_opening
from test_my_attendance import at
from test_overtime import overtime, overtime_fix, shift_fix
from test_punch_corrections import Org
from test_roster_aggregation import MONTH, aggregate, org, save_off_day, submit_person
from test_shift_swaps import later_month

# Tables initialization leaves alone. A new table belongs here or in hr.admin_initialize_roster.
KEPT = {
    "access_feature", "access_feature_grant", "admin_identity_switch", "admin_identity_switch_action", "approval_policy",
    "calendar_entry", "calendar_entry_change", "collector_target", "department", "department_manager", "employee",
    "employee_change_event", "employee_device_mapping", "employee_education", "employee_license",
    "employee_line_binding", "employment_type", "home_feature_seen", "home_layout", "job_duty", "job_title",
    "license_type", "line_binding_event", "line_binding_window", "line_login_session", "profile_change",
    "punch_device", "punch_device_user", "raw_punch", "roster_shift_type", "roster_shift_type_segment",
    "roster_auto_setting", "roster_shift_type_version", "roster_unit_order", "system_admin_grant",
}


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
    assert len(preview) == 31 and preview["roster_shift_segment"] >= 2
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


def tables(conn):
    return {name for name, in conn.execute("""
        SELECT relname FROM pg_class WHERE relnamespace = 'hr'::regnamespace AND relkind IN ('r', 'p')
    """).fetchall()}


def sizes(conn, names):
    return {name: conn.execute(f"SELECT count(*) FROM hr.{name}").fetchone()[0] for name in sorted(names)}


def test_every_table_is_either_cleared_or_kept(isolated_db):
    conn = isolated_db
    cleared = set(initialize(conn, sign_in(conn, make_admin(conn)))["counts"])
    assert cleared & KEPT == set()
    assert cleared | KEPT == tables(conn), "decide whether initialization clears or keeps the new table"


def case_ids(conn):
    return {case for case, in conn.execute("SELECT case_id FROM hr.approval_case").fetchall()}


def test_requests_go_and_profile_changes_stay(isolated_db):
    conn = isolated_db
    org = Org(conn)
    admin = make_admin(conn)
    admin_login = sign_in(conn, admin)
    chief_mail, other_mail = give_email(conn, org.chief), give_email(conn, org.other)

    # An approved leave whose 代班人 changed the roster, its 銷假 waiting on the colleague, and the other requests.
    day, leave_case = covered(conn, org)
    cancel(conn, org.staff, leave_case)
    worked = later_month() + timedelta(days=9)
    overtime_case = overtime(conn, org.staff, at(worked, 17), at(worked, 19), status="submitted")
    overtime_fix(conn, org.staff, overtime_case, out_at=at(worked, 19))
    fixed = shift_fix(conn, org.staff, worked, at(worked, 8), at(worked, 17), in_at=at(worked, 8))
    conn.execute("""
        INSERT INTO hr.punch_correction_break(case_id, break_no, break_start, break_end, out_at)
        VALUES (%s, 1, %s, %s, %s)
    """, (fixed, at(worked, 12), at(worked, 15), at(worked, 12)))
    conn.execute("""
        INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role) VALUES
          ('shift_swap', %s, %s, 'employee')
    """, (org.staff, org.unit))
    conn.execute("""
        INSERT INTO hr.shift_swap(case_id, employee_id, work_date, target_employee_id, target_date, days)
        SELECT max(case_id), %s, %s, %s, %s, '[]' FROM hr.approval_case
    """, (org.staff, worked, org.other, worked))
    set_opening(conn, org.staff, 960, by=admin)
    conn.execute("INSERT INTO hr.comp_leave_opening(employee_id, minutes, set_by) VALUES (%s, 480, %s)", (org.staff, admin))

    # One 個人資料 request still waits on the department head and one was withdrawn; both stay.
    staff_login, other_login = sign_in(conn, org.staff), sign_in(conn, org.other)
    waiting = int(profile.submit(conn, staff_login, "contact", profile.contact(mobilePhone="0912345678"))["caseId"])
    gone = int(profile.submit(conn, other_login, "contact", profile.contact(mobilePhone="0912345679"))["caseId"])
    profile.ask(conn, other_login, "profileWithdraw", caseId=str(gone))
    kept_profile = {case for case, in conn.execute("SELECT case_id FROM hr.profile_change").fetchall()}
    assert {waiting, gone} <= kept_profile
    history = conn.execute("""
        SELECT (SELECT count(*) FROM hr.approval_case_step JOIN hr.profile_change USING (case_id)),
          (SELECT count(*) FROM hr.approval_case_event JOIN hr.profile_change USING (case_id))
    """).fetchone()

    # While an email is being sent nothing is cleared.
    run = begin(conn)
    assert message_to(run, chief_mail) and message_to(run, other_mail)
    preview = initialize(conn, admin_login)["counts"]
    refused = initialize(conn, admin_login, preview)
    assert (refused["status"], refused["error"]) == (409, "通知信寄送中，請稍後再試。")
    finish(conn, run["runId"], [outcome(message) for message in run["messages"]])
    begin(conn)
    # Nor while a LINE message is.
    line.bind(conn, org.chief)
    line.begin(conn, org.chief, failure="無法連線到 LINE")
    told = line.begin(conn, org.chief, org.other)
    refused = initialize(conn, admin_login, initialize(conn, admin_login)["counts"])
    assert (refused["status"], refused["error"]) == (409, "LINE 通知傳送中，請稍後再試。")
    line.finish(conn, told)

    preview = initialize(conn, admin_login)["counts"]
    everything = sizes(conn, preview)
    for name, count in preview.items():
        assert count >= 1 or name in {
            "roster_member_submission", "roster_member_submission_event", "roster_approval_case",
            "roster_approval_case_member", "roster_approval_step", "roster_approval_event", "roster_approval_dependency",
            "roster_unit_plan", "roster_auto_run",
            "roster_shift_segment",
        }, name
    # What stays in a table cleared only in part is not counted.
    assert everything["approval_case"] - preview["approval_case"] == len(kept_profile)
    assert everything["email_notification"] - preview["email_notification"] >= 1
    assert everything["line_notification"] - preview["line_notification"] >= 1

    before = sizes(conn, KEPT)
    # One entry a person, whichever of the two balances were set.
    openings = conn.execute("""
        SELECT count(*) FROM (SELECT employee_id FROM hr.annual_leave_opening
          UNION SELECT employee_id FROM hr.comp_leave_opening) AS o
    """).fetchone()[0]
    assert initialize(conn, admin_login, preview)["counts"] == preview
    assert initialize(conn, admin_login)["counts"] == dict.fromkeys(preview, 0)
    left = sizes(conn, preview)
    assert {name for name, count in left.items() if count} == {
        "approval_case", "approval_case_step", "approval_case_event", "email_run", "email_message", "email_notification",
        "line_run", "line_message", "line_notification"}
    assert case_ids(conn) == kept_profile
    assert (left["approval_case_step"], left["approval_case_event"]) == history
    after = sizes(conn, KEPT)
    assert after.pop("employee_change_event") - before.pop("employee_change_event") == openings
    assert after == before

    # The balance is unset, and the change history says who cleared it.
    assert balance(conn, org.staff)["set"] is False
    actor, change = conn.execute("""
        SELECT c.actor_employee_id, x FROM hr.employee_change_event AS c CROSS JOIN jsonb_array_elements(c.changes) AS x
        WHERE c.employee_id = %s AND x->>'field' = 'annualLeaveOpening'
    """, (org.staff,)).fetchone()
    assert (actor, change) == (
        admin, {"field": "annualLeaveOpening", "before": "16 小時", "after": None, "note": "資料初始化"})

    # The request still waiting is not emailed again, nor told again in LINE.
    assert line.begin(conn, org.chief)["messages"] == []
    assert due_keys(conn, org.chief, org.head, org.other) == [(f"case:{waiting}:1", org.chief, "profile_change")]
    again = begin(conn)
    assert message_to(again, chief_mail) is None and message_to(again, other_mail) is None
    # Numbers go on, so a new case is never taken for an old one.
    fresh = overtime(conn, org.staff, at(worked, 17), at(worked, 19), status="submitted")
    assert fresh > max(kept_profile) and fresh > overtime_case
