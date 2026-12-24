"""Exercise 自動排班: which units may use it and who, what a setting is suggested from, settings kept without overwriting someone
else's, drafts kept as they were made, and that none of it touches a roster, with synthetic units in wjcch_db_test."""

from datetime import timedelta

import psycopg
import pytest

from test_admin_identity_switch import start, switch_request
from test_employee_maintenance import WEB_ROLES, isolated_db, make_admin, sign_in
from test_home_attention import next_month, roster_request
from test_punch_corrections import Org
from test_unit_roster_sheet import approve, ask_sheet, cell, off, sent, text

SETTING = {"spans": [{"start": 480, "end": 960, "need": [2, 2, 2, 2, 2, 1, 1, 1]}], "maxRun": 5, "minRest": 660, "people": []}
RUN = {"setting": {**SETTING, "preferences": {"short": 1000}}, "daysOff": {"1": 9}, "kept": [], "result": [], "shortages": [], "milliseconds": 1200}


def open_unit(conn, unit, is_open=True):
    conn.execute("INSERT INTO hr.roster_auto_setting(department_id, is_open) VALUES (%s, %s)", (unit, is_open))


def read(conn, actor, unit, month, history=True):
    return ask_sheet(conn, actor, "autoRead", unit, month, history=history)


def keep(conn, actor, unit, month, revision, setting=SETTING):
    return ask_sheet(conn, actor, "autoSetting", unit, month, revision=revision, setting=setting)


def rosters(conn):
    return conn.execute("""
        SELECT (SELECT count(*) FROM hr.roster_version), (SELECT count(*) FROM hr.roster_day), (SELECT count(*) FROM hr.roster_unit_plan),
          (SELECT count(*) FROM hr.roster_member_submission), (SELECT count(*) FROM hr.roster_approval_case)
    """).fetchone()


def test_a_unit_uses_it_once_opened(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    # Without a row, and with one that is closed.
    assert read(conn, org.head, org.unit, month) == {"open": False}
    open_unit(conn, org.unit, False)
    assert read(conn, org.head, org.unit, month) == {"open": False}
    assert keep(conn, org.head, org.unit, month, 0)["status"] == 403
    assert ask_sheet(conn, org.head, "autoRun", org.unit, month, run=RUN)["status"] == 403
    conn.execute("UPDATE hr.roster_auto_setting SET is_open = true WHERE department_id = %s", (org.unit,))
    assert read(conn, org.head, org.unit, month, history=False) == {"open": True}
    found = read(conn, org.head, org.unit, month)
    assert (found["open"], found["revision"], found["setting"], found["filled"], found["history"]) == (True, 0, None, None, [])
    assert {row["employeeId"] for row in found["employment"]} >= {org.head, org.staff, org.other}


def test_only_whoever_sends_the_unit(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    open_unit(conn, org.unit)
    for actor in (org.staff, org.chief, org.executive, make_admin(conn)):
        for history in (True, False):
            assert read(conn, actor, org.unit, month, history)["status"] == 403
        assert keep(conn, actor, org.unit, month, 0)["status"] == 403
        assert ask_sheet(conn, actor, "autoRun", org.unit, month, run=RUN)["status"] == 403
    assert conn.execute("SELECT count(*) FROM hr.roster_auto_run WHERE department_id = %s", (org.unit,)).fetchone() == (0,)
    for role in WEB_ROLES:
        if conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
            assert conn.execute("""
                SELECT has_table_privilege(%s, 'hr.roster_auto_setting', 'SELECT'), has_table_privilege(%s, 'hr.roster_auto_run', 'SELECT'),
                  has_function_privilege(%s, 'hr.roster_auto_read(integer, integer, date, boolean)', 'EXECUTE'),
                  has_function_privilege(%s, 'hr.roster_auto_setting_save(integer, integer, integer, jsonb)', 'EXECUTE'),
                  has_function_privilege(%s, 'hr.roster_auto_run_save(integer, integer, date, jsonb)', 'EXECUTE')
            """, (role,) * 5).fetchone() == (False,) * 5
    assert conn.execute("""
        SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('hr.roster_auto_setting'::regclass, 'hr.roster_auto_run'::regclass)
    """).fetchone() == (True,)


def test_a_setting_is_not_overwritten_unseen(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    open_unit(conn, org.unit)
    assert keep(conn, org.head, org.unit, month, 0) == {"revision": 1}
    assert keep(conn, org.head, org.unit, month, 0, {**SETTING, "maxRun": 7})["status"] == 409
    found = read(conn, org.head, org.unit, month)
    assert (found["revision"], found["setting"]) == (1, SETTING)
    assert keep(conn, org.head, org.unit, month, 1, {**SETTING, "maxRun": 4}) == {"revision": 2}
    assert read(conn, org.head, org.unit, month)["setting"]["maxRun"] == 4
    assert conn.execute("""
        SELECT updated_by_employee_id FROM hr.roster_auto_setting WHERE department_id = %s
    """, (org.unit,)).fetchone() == (org.head,)
    for wrong in (None, [], "x"):
        assert keep(conn, org.head, org.unit, month, 2, wrong)["status"] == 422


def test_it_is_suggested_from_rosters_in_force_before_the_month(isolated_db):
    conn = isolated_db
    org = Org(conn)
    open_unit(conn, org.unit)
    month = next_month()
    following = (month + timedelta(days=32)).replace(day=1)
    night = [(1440, 1920)]
    case = sent(conn, org, month, cell(org.staff, month, "A"), cell(org.staff, month + timedelta(days=1), "N", times=night), off(org.other, month))
    assert read(conn, org.head, org.unit, following)["history"] == []
    approve(conn, org, case)
    assert read(conn, org.head, org.unit, following)["history"] == sorted([
        [org.staff, month.isoformat(), "A", [480, 780], [720, 1020]],
        [org.staff, (month + timedelta(days=1)).isoformat(), "N", [1440], [1920]],
        [org.other, month.isoformat(), "R", [], []],
    ])
    # The month itself is on the sheet already, and rosters older than six months are left out.
    assert read(conn, org.head, org.unit, month)["history"] == []
    later = following
    for _ in range(5):
        later = (later + timedelta(days=32)).replace(day=1)
    assert len(read(conn, org.head, org.unit, later)["history"]) == 3
    assert read(conn, org.head, org.unit, (later + timedelta(days=32)).replace(day=1))["history"] == []


def test_every_draft_is_kept_and_no_roster_changes(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    open_unit(conn, org.unit)
    before = rosters(conn)
    first = [{"employeeId": org.staff, "date": month.isoformat(), "code": "A"}]
    second = [{"employeeId": org.staff, "date": month.isoformat(), "code": "R"}]
    assert "runId" in ask_sheet(conn, org.head, "autoRun", org.unit, month, run={**RUN, "result": first})
    assert "runId" in ask_sheet(conn, org.head, "autoRun", org.unit, month, run={**RUN, "result": second})
    assert read(conn, org.head, org.unit, month)["filled"] == second
    assert read(conn, org.head, org.unit, (month + timedelta(days=32)).replace(day=1))["filled"] is None
    assert conn.execute("""
        SELECT result, created_by_employee_id, days_off, solve_ms FROM hr.roster_auto_run WHERE department_id = %s ORDER BY run_id
    """, (org.unit,)).fetchall() == [(result, org.head, {"1": 9}, 1200) for result in (first, second)]
    assert rosters(conn) == before
    for wrong in ({"result": {}}, {"setting": []}, {"kept": None}, {"milliseconds": -1}):
        with pytest.raises(psycopg.errors.IntegrityError), conn.transaction():
            ask_sheet(conn, org.head, "autoRun", org.unit, month, run={**RUN, **wrong})


def test_a_reset_clears_the_drafts_and_keeps_the_setting(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    open_unit(conn, org.unit)
    assert keep(conn, org.head, org.unit, month, 0) == {"revision": 1}
    ask_sheet(conn, org.head, "autoRun", org.unit, month, run=RUN)
    login = sign_in(conn, make_admin(conn))
    reset = lambda expected=None: conn.execute("SELECT hr.admin_initialize_roster(%s, %s::jsonb)",
                                               (login, psycopg.types.json.Jsonb(expected) if expected else None)).fetchone()[0]
    counts = reset()["counts"]
    assert counts["roster_auto_run"] == conn.execute("SELECT count(*) FROM hr.roster_auto_run").fetchone()[0] >= 1
    assert "status" not in reset(counts)
    found = read(conn, org.head, org.unit, month)
    assert (found["filled"], found["revision"], found["setting"]) == (None, 1, SETTING)


def test_a_switched_administrator_is_recorded(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    open_unit(conn, org.unit)
    login = sign_in(conn, make_admin(conn))
    token, key = start(conn, login, org.head)
    as_head = lambda action, **fields: switch_request(conn, login, token, action, unitId=org.unit, month=text(month), **fields)
    assert as_head("autoRead", history=True)["open"] is True
    assert as_head("autoSetting", revision=0, setting=SETTING)["status"] in (400, 409)
    assert as_head("autoSetting", switchId=key, revision=0, setting=SETTING) == {"revision": 1}
    assert "runId" in as_head("autoRun", switchId=key, run=RUN)
    assert conn.execute("""
        SELECT action, month_start FROM hr.admin_identity_switch_action WHERE switch_id = %s ORDER BY action_id
    """, (key,)).fetchall() == [("autoSetting", month), ("autoRun", month)]


def test_the_month_is_checked(isolated_db):
    conn = isolated_db
    org = Org(conn)
    for action in ("autoRead", "autoSetting", "autoRun"):
        assert roster_request(conn, org.head, action, unitId=org.unit, month="2027-13")["status"] == 400
