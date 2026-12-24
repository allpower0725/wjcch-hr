"""Unit-scoped roster shift types, run with synthetic data inside a rolled-back test transaction."""

from datetime import timedelta

from psycopg.errors import CheckViolation, RaiseException, UniqueViolation
from psycopg.types.json import Jsonb
import pytest

from test_admin_identity_switch import login, new_hash
from test_roster_aggregation import MONTH, ROOT, aggregate, org, request, submit_person

DEFAULT_WORK = ["A", "B", "D", "E", "N", "PM", "AM"]
SEED = ROOT / "database/tools/seed-unit-shift-types-2026-12.sql"
UNSEED = ROOT / "database/tools/unseed-unit-shift-types-2026-12.sql"
SURVEYED = {"病房組": 5, "護理安養組": 2, "門診組": 7, "呼吸照護組": 10, "小兒組": 6, "放射科": 5}


def day(offset):
    return MONTH + timedelta(days=offset)


def options(conn, unit):
    return conn.execute("SELECT hr.roster_shift_options(%s)", (unit,)).fetchone()[0]


def selectable(conn, unit, kind="work"):
    return [shift["code"] for shift in options(conn, unit) if shift["selectable"] and shift["kind"] == kind]


def default_id(conn, code):
    return conn.execute("SELECT shift_type_id FROM hr.roster_shift_type WHERE department_id IS NULL AND code=%s",
                        (code,)).fetchone()[0]


def add_shift(conn, unit, code, starts, ends, name=None, sort=10):
    shift = conn.execute("""INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order)
      VALUES (%s,%s,%s,'work',%s) RETURNING shift_type_id""", (unit, code, name or code, sort)).fetchone()[0]
    conn.execute("SELECT hr.roster_publish_shift_type_version(%s,%s,%s,NULL)", (shift, starts, ends))
    return shift


def save(conn, unit, employee, dates, code, starts=(), ends=(), kind="work", legacy=False):
    revision = conn.execute("""SELECT coalesce((SELECT revision FROM hr.roster_version
      WHERE department_id=%s AND month_start=%s AND status='draft'),0)""", (unit, MONTH)).fetchone()[0]
    return conn.execute("""SELECT hr.roster_draft_save(%s,%s,%s,%s,%s,%s::date[],%s,%s::integer[],%s::integer[],%s,NULL,%s)""",
                        (employee, unit, employee, MONTH, revision, list(dates), kind, list(starts), list(ends),
                         code, legacy)).fetchone()[0]


def stored(conn, employee, date):
    return conn.execute("""SELECT d.shift_type_id,d.shift_code,d.shift_type_version_id FROM hr.roster_day AS d
      JOIN hr.roster_version AS v USING(version_id) WHERE v.status='draft' AND d.employee_id=%s AND d.work_date=%s""",
                        (employee, date)).fetchone()


def snapshot(conn, unit, employee):
    version = conn.execute("SELECT version_id FROM hr.roster_version WHERE department_id=%s AND month_start=%s AND status='draft'",
                           (unit, MONTH)).fetchone()[0]
    return conn.execute("SELECT hr.roster_member_snapshot(%s,%s)", (version, employee)).fetchone()[0]


def overview(conn, token):
    return conn.execute("SELECT hr.admin_shift_types(%s)", (token,)).fetchone()[0]


def admin_save(conn, token, **fields):
    return conn.execute("SELECT hr.admin_shift_type_save(%s,%s)", (token, Jsonb(fields))).fetchone()[0]


def unit_shifts(result, unit):
    return [shift for shift in result["shifts"] if shift["unitId"] == unit]


def unit_state(result, unit):
    return next(item for item in result["units"] if item["id"] == unit)


def test_unit_uses_default_list_until_it_has_an_active_shift(org):
    conn, rehab, unit, *_ = org
    other = conn.execute("INSERT INTO hr.department(name,parent_id) VALUES ('Test other roster group',%s) RETURNING department_id",
                         (rehab,)).fetchone()[0]
    assert selectable(conn, unit) == DEFAULT_WORK
    assert selectable(conn, unit, "off") == ["R", "RQ", "AL", "CL"]
    legacy = {shift["code"]: shift["selectable"] for shift in options(conn, unit) if shift["legacy"]}
    assert legacy == {"X": False, "OFF": False}

    own = add_shift(conn, unit, "D", [480], [1200], "長日班")
    assert selectable(conn, unit) == ["D"]
    assert [shift["id"] for shift in options(conn, unit) if shift["selectable"] and shift["kind"] == "work"] == [own]
    assert selectable(conn, unit, "off") == ["R", "RQ", "AL", "CL"]
    assert selectable(conn, other) == DEFAULT_WORK
    assert conn.execute("SELECT hr.roster_shift_options()").fetchone()[0] == options(conn, None)

    conn.execute("UPDATE hr.roster_shift_type SET is_active=false WHERE shift_type_id=%s", (own,))
    assert selectable(conn, unit) == DEFAULT_WORK


def test_shift_type_constraints(org):
    conn, _, unit, *_ = org
    add_shift(conn, unit, "D", [480], [1200])
    with pytest.raises(UniqueViolation), conn.transaction():
        add_shift(conn, unit, "D", [480], [960])
    with pytest.raises(CheckViolation), conn.transaction():
        add_shift(conn, unit, "6-10", [1080], [1320])
    with pytest.raises(CheckViolation), conn.transaction():
        conn.execute("""INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order)
          VALUES (%s,'Z','Unit leave','off',10)""", (unit,))
    assert add_shift(conn, unit, "P:6-10", [1080], [1320])


def test_saved_days_keep_their_shift_after_the_unit_switches_lists(org):
    conn, _, unit, _, _, _, first, _, _ = org
    assert save(conn, unit, first, [day(0)], "D", [480], [960])["revision"] == 1
    assert save(conn, unit, first, [day(1)], "PM", [480], [720])["revision"] == 2
    assert stored(conn, first, day(0))[0] == default_id(conn, "D")

    own = add_shift(conn, unit, "D", [480], [1200], "長日班")
    listed = [(shift["code"], shift["id"], shift["selectable"]) for shift in options(conn, unit) if shift["code"] in ("D", "PM")]
    assert listed == [("D", own, True), ("D", default_id(conn, "D"), False), ("PM", default_id(conn, "PM"), False)]

    assert "revision" in save(conn, unit, first, [day(0)], "D", [480], [960])
    assert stored(conn, first, day(0))[:2] == (own, "D")
    assert "revision" in save(conn, unit, first, [day(1)], "PM", [480], [720])
    assert stored(conn, first, day(1))[0] == default_id(conn, "PM")
    assert save(conn, unit, first, [day(2)], "PM", [480], [720])["status"] == 422
    assert save(conn, unit, first, [day(1), day(2)], "PM", [480], [720])["status"] == 422
    assert "revision" in save(conn, unit, first, [day(3)], "R", kind="off")
    assert "revision" in save(conn, unit, first, [day(4)], None, [480], [600], legacy=True)
    assert "revision" in save(conn, unit, first, [day(4)], "X", [480], [660])


def test_codes_of_another_unit_are_rejected(org):
    conn, rehab, unit, _, _, _, first, _, _ = org
    other = conn.execute("INSERT INTO hr.department(name,parent_id) VALUES ('Test other roster group',%s) RETURNING department_id",
                         (rehab,)).fetchone()[0]
    add_shift(conn, other, "Q", [480], [960])
    assert save(conn, unit, first, [day(0)], "Q", [480], [960])["status"] == 422


def test_published_versions_pin_scheduled_days(org):
    conn, _, unit, _, _, _, first, _, _ = org
    own = add_shift(conn, unit, "D", [480], [1200])
    assert "revision" in save(conn, unit, first, [day(0)], "D", [480], [1200])
    pinned = stored(conn, first, day(0))[2]
    assert pinned is not None
    conn.execute("SELECT hr.roster_publish_shift_type_version(%s,%s,%s,NULL)", (own, [480], [1260]))
    assert stored(conn, first, day(0))[2] == pinned
    assert snapshot(conn, unit, first)[0]["segments"][0]["end"] == "20:00"
    assert "revision" in save(conn, unit, first, [day(1)], "D", [480], [1260])
    assert stored(conn, first, day(1))[2] not in (None, pinned)


def test_snapshots_and_case_details_follow_shift_ids(org):
    conn, _, unit, _, _, manager, first, _, _ = org
    assert "revision" in save(conn, unit, first, [day(0)], "D", [480], [960])
    own = add_shift(conn, unit, "D", [480], [1200], "長日班")
    assert "revision" in save(conn, unit, first, [day(1)], "D", [480], [1200])
    assert "revision" in save(conn, unit, first, [day(2)], None, [480], [600], legacy=True)
    days = snapshot(conn, unit, first)
    assert [item.get("shiftId") for item in days] == [default_id(conn, "D"), own, None]
    assert "shiftId" not in days[2]

    review = request(conn, manager, "reviewMonth", unitId=unit, month=MONTH.strftime("%Y-%m"))
    assert {own, default_id(conn, "D")} <= {shift["id"] for shift in review["shifts"]}

    revision = conn.execute("SELECT revision FROM hr.roster_version WHERE department_id=%s AND status='draft'", (unit,)).fetchone()[0]
    assert "submissionId" in submit_person(conn, first, unit, first, revision)
    case = aggregate(conn, manager, unit)["caseId"]
    default_name = conn.execute("SELECT name FROM hr.roster_shift_type WHERE shift_type_id=%s", (default_id(conn, "D"),)).fetchone()[0]
    detail = request(conn, manager, "detail", caseId=case)
    assert [item["shift"] for item in detail["days"] if item["employee"] == "Test first employee"] == [default_name, "長日班", "自訂工時"]
    direct = conn.execute("SELECT hr.roster_approval_detail_before_packets(%s,%s)", (manager, int(case))).fetchone()[0]
    assert {(item["date"], item["shift"]) for item in direct["days"] if item["employee"] == "Test first employee"} == {
        (day(0).isoformat(), default_name), (day(1).isoformat(), "長日班"), (day(2).isoformat(), "自訂工時")}


def test_admin_shift_types_require_a_system_administrator(org):
    conn, _, unit, _, _, _, first, _, admin = org
    employee = login(conn, first)
    assert overview(conn, new_hash())["status"] == 401
    assert overview(conn, employee)["status"] == 403
    assert admin_save(conn, employee, action="revertDefault", unitId=unit)["status"] == 403
    state = overview(conn, login(conn, admin))
    assert unit_state(state, unit)["mode"] == "default"
    assert [shift["code"] for shift in state["shifts"] if shift["unitId"] is None and shift["active"]] == DEFAULT_WORK


def test_admin_create_validates_fields(org):
    conn, rehab, unit, _, _, _, _, _, admin = org
    token = login(conn, admin)
    base = dict(action="create", unitId=unit, code="P:6-10", name="P:6-10", note=None, starts=[1080], ends=[1320])
    for change, field in [({"code": "6-10"}, "code"), ({"code": "R"}, "code"), ({"code": "X"}, "code"),
                          ({"name": " "}, "name"), ({"name": "班" * 21}, "name"), ({"note": "註" * 101}, "note"),
                          ({"starts": [480, 600], "ends": [720, 900]}, "segments"),
                          ({"starts": [0, 100, 200, 300, 400], "ends": [50, 150, 250, 350, 450]}, "segments"),
                          ({"starts": [600], "ends": [600]}, "segments"), ({"starts": [0], "ends": [2880]}, "segments")]:
        result = admin_save(conn, token, **{**base, **change})
        assert (result.get("status"), result.get("field")) == (422, field), change
    assert admin_save(conn, token, **{**base, "unitId": 2147483000})["status"] == 404

    created = admin_save(conn, token, **base)
    assert unit_state(created, unit)["mode"] == "own" and unit_state(created, unit)["activeCount"] == 1
    [shift] = unit_shifts(created, unit)
    assert (shift["code"], shift["segments"], shift["revision"], shift["active"]) == ("P:6-10", [{"start": 1080, "end": 1320}], 0, True)
    assert admin_save(conn, token, **base)["field"] == "code"
    assert all(item["id"] != rehab for item in created["units"])
    assert selectable(conn, unit) == ["P:6-10"]


def test_admin_update_publishes_only_changed_times(org):
    conn, _, unit, _, _, _, first, _, admin = org
    token = login(conn, admin)
    created = admin_save(conn, token, action="create", unitId=unit, code="D", name="長日班", note=None, starts=[480], ends=[1200])
    shift_id = unit_shifts(created, unit)[0]["id"]
    assert "revision" in save(conn, unit, first, [day(0)], "D", [480], [1200])
    versions = "SELECT count(*) FROM hr.roster_shift_type_version WHERE shift_type_id=%s"

    renamed = admin_save(conn, token, action="update", id=shift_id, revision=0, name="日班", note="中間需打卡", starts=[480], ends=[1200])
    assert unit_shifts(renamed, unit)[0]["name"] == "日班" and unit_shifts(renamed, unit)[0]["note"] == "中間需打卡"
    assert conn.execute(versions, (shift_id,)).fetchone()[0] == 1
    assert admin_save(conn, token, action="update", id=shift_id, revision=0, name="日班", note=None, starts=[480], ends=[1260])["status"] == 409
    moved = admin_save(conn, token, action="update", id=shift_id, revision=1, name="日班", note=None, starts=[480], ends=[1260])
    assert unit_shifts(moved, unit)[0]["segments"] == [{"start": 480, "end": 1260}]
    assert conn.execute(versions, (shift_id,)).fetchone()[0] == 2
    assert snapshot(conn, unit, first)[0]["segments"][0]["end"] == "20:00"
    assert admin_save(conn, token, action="update", id=default_id(conn, "R"), revision=0, name="例假", note=None, starts=[0], ends=[60])["status"] == 404


def test_admin_deactivation_falls_back_and_keeps_one_default(org):
    conn, _, unit, _, _, _, _, _, admin = org
    token = login(conn, admin)
    created = admin_save(conn, token, action="create", unitId=unit, code="D", name="D", note=None, starts=[480], ends=[960])
    shift = unit_shifts(created, unit)[0]
    off = admin_save(conn, token, action="setActive", id=shift["id"], revision=shift["revision"], active=False)
    assert unit_state(off, unit)["mode"] == "default" and selectable(conn, unit) == DEFAULT_WORK

    for code in DEFAULT_WORK[:-1]:
        current = next(item for item in overview(conn, token)["shifts"] if item["unitId"] is None and item["code"] == code)
        assert "shifts" in admin_save(conn, token, action="setActive", id=current["id"], revision=current["revision"], active=False)
    last = next(item for item in overview(conn, token)["shifts"] if item["unitId"] is None and item["code"] == DEFAULT_WORK[-1])
    assert admin_save(conn, token, action="setActive", id=last["id"], revision=last["revision"], active=False)["status"] == 422


def test_admin_copy_revert_and_move(org):
    conn, _, unit, _, _, _, _, _, admin = org
    token = login(conn, admin)
    copied = admin_save(conn, token, action="copyDefault", unitId=unit)
    assert [shift["code"] for shift in unit_shifts(copied, unit) if shift["active"]] == DEFAULT_WORK
    defaults = {shift["code"]: shift["segments"] for shift in copied["shifts"] if shift["unitId"] is None}
    assert all(shift["segments"] == defaults[shift["code"]] for shift in unit_shifts(copied, unit))
    assert admin_save(conn, token, action="copyDefault", unitId=unit)["status"] == 409

    second = unit_shifts(copied, unit)[1]
    moved = admin_save(conn, token, action="move", id=second["id"], revision=second["revision"], direction="up")
    assert [shift["code"] for shift in unit_shifts(moved, unit) if shift["active"]][:2] == ["B", "A"]
    first = unit_shifts(moved, unit)[0]
    assert admin_save(conn, token, action="move", id=first["id"], revision=first["revision"], direction="up")["status"] == 422

    reverted = admin_save(conn, token, action="revertDefault", unitId=unit)
    assert unit_state(reverted, unit)["mode"] == "default"
    assert not any(shift["active"] for shift in unit_shifts(reverted, unit))
    assert admin_save(conn, token, action="revertDefault", unitId=unit)["status"] == 409
    again = admin_save(conn, token, action="copyDefault", unitId=unit)
    assert len([shift for shift in unit_shifts(again, unit) if shift["active"]]) == len(DEFAULT_WORK)


def test_surveyed_shift_types_import_once_and_can_be_removed(org):
    conn, rehab, *_ = org
    units = {name: conn.execute("INSERT INTO hr.department(name,parent_id) VALUES (%s,%s) RETURNING department_id",
                                (name, rehab)).fetchone()[0] for name in SURVEYED}
    ward_nurse = conn.execute("""INSERT INTO hr.employee(employee_no,name,department_id,hire_date)
      VALUES ('UST-WARD','Test ward nurse',%s,'2000-01-01') RETURNING employee_id""", (units["病房組"],)).fetchone()[0]
    conn.execute(SEED.read_text(encoding="utf-8"))

    listed = {name: [shift for shift in options(conn, unit) if shift["selectable"] and shift["kind"] == "work"]
              for name, unit in units.items()}
    assert {name: len(shifts) for name, shifts in listed.items()} == SURVEYED
    by_code = {(name, shift["code"]): shift for name, shifts in listed.items() for shift in shifts}
    assert [shift["code"] for shift in listed["門診組"]] == ["A", "D", "B", "C", "PM", "AM", "P:6-10"]
    assert [shift["name"] for shift in listed["病房組"]] == ["D班", "E班", "N班", "D8", "N8"]
    assert by_code[("病房組", "N8")]["defaults"] == [{"start": 960, "end": 1920}]
    assert by_code[("呼吸照護組", "N8")]["defaults"] == [{"start": 1200, "end": 1920}]
    assert by_code[("呼吸照護組", "B3")]["defaults"] == [{"start": 480, "end": 1200}]
    assert by_code[("放射科", "C")]["defaults"] == [{"start": 510, "end": 750}, {"start": 810, "end": 1290}]
    assert by_code[("小兒組", "P:5-9")]["defaults"] == [{"start": 1020, "end": 1260}]
    assert {key for key, shift in by_code.items() if shift["note"]} == {("門診組", "B"), ("小兒組", "B")}
    assert by_code[("門診組", "B")]["note"] == "中間需打卡"
    assert not any(code == "8-10" for _, code in by_code)

    with pytest.raises(RaiseException), conn.transaction():
        conn.execute(SEED.read_text(encoding="utf-8"))

    assert "revision" in save(conn, units["病房組"], ward_nurse, [day(0)], "D8", [480], [960])
    conn.execute(UNSEED.read_text(encoding="utf-8"))
    remaining = conn.execute("""SELECT code,is_active FROM hr.roster_shift_type WHERE department_id=ANY(%s)""",
                             (list(units.values()),)).fetchall()
    assert remaining == [("D8", False)]
    assert all(selectable(conn, unit) == DEFAULT_WORK for unit in units.values())
    assert stored(conn, ward_nurse, day(0))[1] == "D8"
