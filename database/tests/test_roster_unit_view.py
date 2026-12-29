"""Check the effective marker on roster days and the read-only unit view for ordinary staff."""

from psycopg.types.json import Jsonb

from test_admin_identity_switch import login, start, switch_request
from test_roster_aggregation import MONTH, aggregate, org, request, submit_person


def save_note_day(conn, actor, unit, employee, revision, day, note):
    return conn.execute(
        """SELECT hr.roster_draft_save(%s, %s, %s, %s, %s, ARRAY[%s::date],
          'off', '{}'::integer[], '{}'::integer[], 'R', %s, false)""",
        (actor, unit, employee, MONTH, revision, day, note),
    ).fetchone()[0]


def make_first_effective_and_keep_second_draft(org):
    """First employee's day takes effect through the real route; the second only saves a draft."""
    conn, rehab, unit, hospital, acting, manager, first, second, admin = org
    assert save_note_day(conn, first, unit, first, 0, "2026-12-01", "first private note")["revision"] == 1
    assert submit_person(conn, first, unit, first, 1)["submissionId"]
    lower = aggregate(conn, manager, unit)["caseId"]
    pending = request(conn, acting, "reviewCase", caseId=lower)
    assert request(conn, acting, "approve", caseId=lower, position=pending["position"],
                   hospitalAction="notify")["effective"]
    revision = conn.execute("""SELECT revision FROM hr.roster_version
      WHERE department_id=%s AND month_start=%s AND status='draft'""", (unit, MONTH)).fetchone()
    assert save_note_day(conn, second, unit, second, revision[0] if revision else 0,
                         "2026-12-02", "second private note").get("revision")


def unit_view(conn, actor, unit, month=MONTH):
    return conn.execute("SELECT hr.roster_unit_view(%s, %s, %s)", (actor, unit, month)).fetchone()[0]


def test_workspace_days_say_whether_they_are_effective(org):
    conn, _, unit, _, _, _, first, second, _ = org
    make_first_effective_and_keep_second_draft(org)
    days = conn.execute("SELECT days FROM hr.roster_workspace_draft(%s, %s, %s)",
                        (unit, MONTH, Jsonb([{"employeeId": first}, {"employeeId": second}]))).fetchone()[0]
    marks = {(day["employeeId"], day["date"]): day["effective"] for day in days}
    assert marks == {(first, "2026-12-01"): True, (second, "2026-12-02"): False}
    assert all("note" in day for day in days)


def test_ordinary_staff_see_their_unit_without_notes_or_employee_numbers(org):
    conn, _, unit, hospital, acting, manager, first, second, admin = org
    make_first_effective_and_keep_second_draft(org)
    view = unit_view(conn, second, unit)
    assert [person["employeeId"] for person in view["people"]] == [acting, first, second]
    assert all(set(person) == {"employeeId", "name", "jobTitle"} for person in view["people"])
    assert {(day["employeeId"], day["date"], day["effective"]) for day in view["days"]} == {
        (first, "2026-12-01", True), (second, "2026-12-02", False)}
    assert all("note" not in day for day in view["days"])


def test_unit_view_is_limited_to_active_members_of_the_unit(org):
    conn, rehab, unit, hospital, acting, manager, first, second, admin = org
    make_first_effective_and_keep_second_draft(org)
    # Whoever manages the unit reads its roster elsewhere: this view tells them only the days on leave.
    for above in (hospital, manager, admin):
        assert unit_view(conn, above, unit) == {"leaveDays": []}
    assert unit_view(conn, first, rehab) is None
    assert unit_view(conn, first, unit, "2026-12-15") is None
    conn.execute("UPDATE hr.employee SET employment_status='on_leave' WHERE employee_id=%s", (second,))
    assert unit_view(conn, second, unit) is None
    assert [person["employeeId"] for person in unit_view(conn, first, unit)["people"]] == [acting, first]


def test_identity_switch_opens_the_same_unit_view(org):
    conn, _, unit, _, acting, manager, first, second, admin = org
    make_first_effective_and_keep_second_draft(org)
    admin_login = login(conn, admin)
    token, _ = start(conn, admin_login, second)
    view = switch_request(conn, admin_login, token, "unitView", unitId=unit, month="2026-12")
    assert view == unit_view(conn, second, unit)
    assert switch_request(conn, admin_login, token, "unitView", unitId=unit, month="2026-13")["status"] == 422
    manager_token, _ = start(conn, admin_login, manager)
    assert switch_request(conn, admin_login, manager_token, "unitView", unitId=unit, month="2026-12") == {"leaveDays": []}


def test_unit_view_is_not_granted_to_public(org):
    conn = org[0]
    assert conn.execute("""SELECT NOT EXISTS (
        SELECT 1 FROM pg_proc AS p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS a
        WHERE p.oid='hr.roster_unit_view(integer,integer,date)'::regprocedure AND a.grantee=0)""").fetchone() == (True,)
