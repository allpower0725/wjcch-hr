"""Exercise 值班, the extra on a day that already has a shift or a day off: adding it to a unit's 班別設定, planning it in a
draft and on 全單位排班, sending it, and what 調班, 代班人 and 請假 do with it, with synthetic units in wjcch_db_test."""

from datetime import timedelta
import json

import psycopg
import pytest

from test_admin_identity_switch import login
from test_employee_maintenance import isolated_db
from test_home_attention import next_month
from test_my_attendance import at
from test_punch_corrections import Org
from test_punch_roster_check import check
from test_roster_aggregation import org
from test_shift_swaps import (a_case, apply, approve_route, ask, when, cover_refused, covers, leave, plan, snapshot as effective,
                              swap_submit, today, whole)
from test_unit_roster_sheet import approve, cell, off, send, sent, sheet
from test_unit_shift_types import (DEFAULT_WORK, MONTH, admin_save, add_shift, day, options, overview, save, selectable,
                                   snapshot, unit_shifts, unit_state)


def duty_type(conn, unit, code="DUTY", starts=1440, ends=1920, name="值班"):
    shift = add_shift(conn, unit, code, [starts], [ends], name)
    conn.execute("UPDATE hr.roster_shift_type SET is_duty = true WHERE shift_type_id = %s", (shift,))
    return shift


def version_of(conn, shift):
    return conn.execute("SELECT active_version_id FROM hr.roster_shift_type WHERE shift_type_id = %s", (shift,)).fetchone()[0]


def on_duty(conn, person, date, shift):
    """Puts 值班 on a day in force."""
    conn.execute("UPDATE hr.roster_day SET duty_version_id = %s WHERE employee_id = %s AND work_date = %s",
                 (version_of(conn, shift), person, date))


def duties(found, person):
    return {int(item["date"][-2:]): item["duty"]["code"] for item in found["days"]
            if item["employeeId"] == person and "duty" in item}


def with_duty(change, code="DUTY"):
    return {**change, "duty": code}


# --- 班別設定 ---------------------------------------------------------------------------------------------------------

def test_a_unit_adds_it_beside_the_shifts_it_uses(org):
    conn, _, unit, _, _, _, _, _, admin = org
    token = login(conn, admin)
    base = dict(action="create", unitId=unit, code="DUTY", name="值班", note=None, starts=[1440], ends=[1920], duty=True)
    assert admin_save(conn, token, **{**base, "unitId": None})["error"] == "值班只能在單位的班別中新增。"
    assert admin_save(conn, token, **{**base, "starts": [0, 600], "ends": [60, 660]})["field"] == "segments"
    assert admin_save(conn, token, **{**base, "code": "A"})["field"] == "code"
    assert admin_save(conn, token, **{**base, "duty": "yes"})["status"] == 422

    created = admin_save(conn, token, **base)
    # The unit still uses the hospital's shifts.
    assert (unit_state(created, unit)["mode"], unit_state(created, unit)["activeCount"]) == ("default", 0)
    [shift] = unit_shifts(created, unit)
    assert (shift["duty"], shift["segments"], shift["usedDays"]) == (True, [{"start": 1440, "end": 1920}], 0)
    assert all(item["duty"] is False for item in created["shifts"] if item["unitId"] is None)
    assert selectable(conn, unit) == DEFAULT_WORK and selectable(conn, unit, "duty") == ["DUTY"]
    assert admin_save(conn, token, **{**base, "duty": False})["field"] == "code"

    # A 值班 whose code the hospital took for a shift later is not turned into that shift.
    conn.execute("UPDATE hr.roster_shift_type SET code = 'A' WHERE shift_type_id = %s", (shift["id"],))
    clash = admin_save(conn, token, action="copyDefault", unitId=unit)
    assert clash == {"status": 409, "error": "這個單位的值班代號「A」和預設班別相同，不能複製。"}
    assert len(unit_shifts(overview(conn, token), unit)) == 1
    conn.execute("UPDATE hr.roster_shift_type SET code = 'DUTY' WHERE shift_type_id = %s", (shift["id"],))

    # Changing between the hospital's shifts and its own leaves it alone, and it is ordered on its own.
    copied = admin_save(conn, token, action="copyDefault", unitId=unit)
    assert unit_state(copied, unit)["activeCount"] == len(DEFAULT_WORK)
    second = admin_save(conn, token, **{**base, "code": "ON2", "name": "二線值班"})
    [last] = [item for item in unit_shifts(second, unit) if item["code"] == "ON2"]
    moved = admin_save(conn, token, action="move", id=last["id"], revision=0, direction="up")
    assert [item["code"] for item in unit_shifts(moved, unit) if item["duty"]] == ["ON2", "DUTY"]
    reverted = admin_save(conn, token, action="revertDefault", unitId=unit)
    assert [item["code"] for item in unit_shifts(reverted, unit) if item["active"]] == ["ON2", "DUTY"]

    [shift] = [item for item in unit_shifts(reverted, unit) if item["code"] == "DUTY"]
    assert admin_save(conn, token, action="update", id=shift["id"], revision=shift["revision"], name="值班", note=None,
                      starts=[0, 600], ends=[60, 660])["field"] == "segments"


def test_only_shifts_can_be_one(isolated_db):
    with pytest.raises(psycopg.errors.CheckViolation), isolated_db.transaction():
        isolated_db.execute("UPDATE hr.roster_shift_type SET is_duty = true WHERE code = 'R' AND department_id IS NULL")


# --- 編輯班次 ---------------------------------------------------------------------------------------------------------

def test_a_draft_day_takes_it_with_a_shift_or_a_day_off(org):
    conn, _, unit, _, _, _, first, second, admin = org
    plain = save(conn, unit, second, [day(0)], "B", [960], [1440])
    assert "revision" in plain
    before = snapshot(conn, unit, second)
    shift = duty_type(conn, unit)
    assert snapshot(conn, unit, second) == before and "duty" not in before[0]

    assert "revision" in save(conn, unit, first, [day(0), day(1)], "B+DUTY", [960], [1440])
    assert "revision" in save(conn, unit, first, [day(2)], "R+DUTY", kind="off")
    found = snapshot(conn, unit, first)
    duty = {"code": "DUTY", "shiftId": shift, "start": 1440, "end": 1920}
    assert [(item["code"], item.get("duty")) for item in found] == [("B", duty), ("B", duty), ("R", duty)]
    # Its hours are not the shift's: the next morning's shift does not overlap.
    assert "revision" in save(conn, unit, first, [day(3)], "A", [480], [960])

    # Saved again a day keeps the times it had; a day that gets it now takes today's.
    conn.execute("SELECT hr.roster_publish_shift_type_version(%s, '{1440}', '{1980}', NULL)", (shift,))
    assert "revision" in save(conn, unit, first, [day(0), day(3)], "B+DUTY", [960], [1440])
    assert [item["duty"]["end"] for item in snapshot(conn, unit, first) if item["code"] == "B"] == [1920, 1920, 1980]
    # Without it in the request it is taken off, and clearing the day clears it too.
    assert "revision" in save(conn, unit, first, [day(0)], "B", [960], [1440])
    assert "duty" not in snapshot(conn, unit, first)[0]
    assert "revision" in save(conn, unit, first, [day(1)], None, kind=None)
    assert [item["date"][-2:] for item in snapshot(conn, unit, first)] == ["01", "03", "04"]

    assert save(conn, unit, first, [day(4)], "B+NONE", [960], [1440])["status"] == 422
    # It is never a day's shift.
    assert save(conn, unit, first, [day(4)], "DUTY", [1440], [1920])["status"] == 422
    # Taken out of use it stays where it is.
    conn.execute("UPDATE hr.roster_shift_type SET is_active = false WHERE shift_type_id = %s", (shift,))
    assert save(conn, unit, first, [day(4)], "B+DUTY", [960], [1440])["status"] == 422
    assert "revision" in save(conn, unit, first, [day(3)], "R+DUTY", kind="off")
    assert [(item["kind"], item["selectable"]) for item in options(conn, unit) if item["code"] == "DUTY"] == [("duty", False)]
    assert unit_shifts(overview(conn, login(conn, admin)), unit)[0]["usedDays"] == 2


# --- 全單位排班 -------------------------------------------------------------------------------------------------------

def test_the_sheet_sends_it_and_a_change_of_it(isolated_db):
    conn = isolated_db
    org = Org(conn)
    month = next_month()
    first, second = month + timedelta(days=4), month + timedelta(days=5)
    duty_type(conn, org.unit)
    case = sent(conn, org, month, with_duty(cell(org.staff, first, "B", times=[(960, 1440)])), off(org.staff, second),
                off(org.other, first), off(org.other, second))
    assert duties(sheet(conn, org.head, org.unit, month), org.staff) == {5: "DUTY"}
    approve(conn, org, case)
    assert effective(conn, org.staff, first)["duty"]["code"] == "DUTY"

    # Nothing else changed, it still is a change to send, and only that day is listed for approval.
    again = send(conn, org.head, org.unit, month, cell(org.staff, first, "B", times=[(960, 1440)]), with_duty(off(org.other, first)))
    assert "caseId" in again, again
    seen = check(conn, "hr.roster_review_month(%s, %s, %s, %s)", org.chief, org.unit, month, int(again["caseId"]))
    assert [(item["employeeId"], "duty" in item["before"], "duty" in item["after"]) for item in seen["changes"]] == sorted(
        [(org.staff, True, False), (org.other, False, True)])
    approve(conn, org, int(again["caseId"]))
    found = sheet(conn, org.head, org.unit, month)
    assert (duties(found, org.staff), duties(found, org.other)) == ({}, {5: "DUTY"})

    refused = send(conn, org.head, org.unit, month, with_duty(off(org.staff, first), "NONE"))
    assert [(item["employeeId"], item["message"]) for item in refused["problems"]] == [
        (org.staff, "值班 NONE 已不能使用，請取消或改排")]


# --- 調班、代班與請假 --------------------------------------------------------------------------------------------------

def test_it_changes_hands_with_the_day(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    date = today() + timedelta(days=2)
    shift = duty_type(conn, org.unit)
    ward.day_shift(org.staff, date)
    ward.shift(org.other, date, (at(date, 16), at(date, 24)))
    on_duty(conn, org.other, date, shift)
    quoted = plan(conn, org.staff, date, org.other, date)
    assert quoted["problem"] is None
    case = swap_submit(conn, org.staff, date, org.other, date)
    assert "caseId" in case, case
    apply(conn, a_case(conn, org.staff, org.unit), org.head, quoted["changes"])
    assert effective(conn, org.staff, date)["duty"]["code"] == "DUTY"
    assert "duty" not in effective(conn, org.other, date)
    label = check(conn, "hr.roster_change_labels(%s::jsonb)", json.dumps(quoted["changes"]))
    assert label[0]["after"]["duty"] == {"code": "DUTY", "name": "值班", "start": 1440, "end": 1920}
    assert "duty" not in label[0]["before"]


def test_a_change_of_it_alone_makes_a_case_out_of_date(isolated_db):
    conn = isolated_db
    org = Org(conn)
    date = today() + timedelta(days=2)
    shift = duty_type(conn, org.unit)
    for person in (org.staff, org.other):
        org.ward.day_shift(person, date)
    changes = plan(conn, org.staff, date, org.other, date)["changes"]
    on_duty(conn, org.other, date, shift)
    with pytest.raises(psycopg.Error, match="班表已異動"), conn.transaction():
        apply(conn, a_case(conn, org.staff, org.unit), org.head, changes)


def test_a_substitute_takes_it_over_for_the_whole_shift(isolated_db):
    conn = isolated_db
    org = Org(conn)
    ward = org.ward
    date, second = today() + timedelta(days=2), today() + timedelta(days=3)
    shift = duty_type(conn, org.unit)
    for when in (date, second):
        ward.day_shift(org.staff, when)
        ward.preset(org.other, when, "OFF")
        on_duty(conn, org.staff, when, shift)
    on_duty(conn, org.other, second, shift)
    assert whole(conn, org.staff, second, substitutes=covers((second, org.other))) == cover_refused(
        second, "代班人這天已有值班，不能再接這班的值班。")

    part = check(conn, "hr.substitute_plan(%s, %s::jsonb, %s, %s, %s)", org.staff,
                 json.dumps({"date": date.isoformat(), "whole": False}), org.other, at(date, 8), at(date, 12))
    assert part["problem"] is None and "duty" not in part["changes"][0]["after"]

    asked = whole(conn, org.staff, date, substitutes=covers((date, org.other)))
    assert "caseId" in asked, asked
    alone = whole(conn, org.staff, second)
    assert "caseId" in alone, alone

    def found():
        months = {date.replace(day=1), second.replace(day=1)}
        listed = {item["date"]: item.get("duty") for month in months for item in sheet(conn, org.head, org.unit, month)["leaveDays"]}
        # 主管簽核 has the same, without the leave that leaves 值班 as it was.
        review = [check(conn, "hr.roster_review_month(%s, %s, %s, NULL)", org.head, org.unit, month) for month in months]
        assert {item["date"]: item["duty"] for seen in review for item in seen["leaveDays"]} == {
            day: duty for day, duty in listed.items() if duty}
        return listed

    # The 值班 stays with the one on leave until the 代班人 is approved, and is the 代班人's from then on.
    assert found() == {date.isoformat(): None, second.isoformat(): "open"}
    assert leave(conn, org.other, "swapConfirm", caseId=asked["caseId"])["effective"] is False
    assert approve_route(conn, org, asked["caseId"])["effective"] is True
    assert found() == {date.isoformat(): "covered", second.isoformat(): "open"}
    assert effective(conn, org.other, date)["duty"]["code"] == "DUTY"


def test_leave_asked_for_lets_only_the_duty_change(isolated_db):
    conn = isolated_db
    org = Org(conn)
    date = today() + timedelta(days=3)
    month = date.replace(day=1)
    shift = duty_type(conn, org.unit)
    org.ward.preset(org.staff, date, "A")
    org.ward.preset(org.other, date, "OFF")
    on_duty(conn, org.staff, date, shift)
    span = effective(conn, org.staff, date)["segments"]

    asked = ask(conn, org.staff, when(span[0]["start"]), when(span[-1]["end"]))
    assert "caseId" in asked, asked
    refused = send(conn, org.head, org.unit, month, off(org.staff, date))
    assert "leave" in [item["kind"] for item in refused["problems"]]
    given = send(conn, org.head, org.unit, month, cell(org.staff, date, "A"), with_duty(off(org.other, date)))
    assert "caseId" in given, given


def test_someone_covering_keeps_their_own(isolated_db):
    conn = isolated_db
    org = Org(conn)
    date = today() + timedelta(days=2)
    shift = duty_type(conn, org.unit)
    org.ward.day_shift(org.staff, date)
    org.ward.preset(org.other, date, "OFF")
    on_duty(conn, org.other, date, shift)
    found = check(conn, "hr.substitute_plan(%s, %s::jsonb, %s)", org.staff,
                  json.dumps({"date": date.isoformat(), "whole": True}), org.other)
    assert found["problem"] is None
    assert (found["changes"][0]["after"]["kind"], found["changes"][0]["after"]["duty"]["code"]) == ("work", "DUTY")
