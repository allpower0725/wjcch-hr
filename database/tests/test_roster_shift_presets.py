from datetime import timedelta

import pytest
from psycopg.errors import CheckViolation

from test_roster_aggregation import MONTH, org, submit_person


def save(conn, employee, unit, revision, day, code, starts, ends, note=None):
    return conn.execute("""SELECT hr.roster_draft_save(%s,%s,%s,%s,%s,ARRAY[%s::date],
      'work',%s,%s,%s,%s,false)""", (employee, unit, employee, MONTH, revision, day, starts, ends, code, note)).fetchone()[0]


def publish(conn, code, starts, ends):
    return conn.execute("""SELECT hr.roster_publish_shift_type_version(
      (SELECT shift_type_id FROM hr.roster_shift_type WHERE department_id IS NULL AND code=%s),%s,%s,NULL)""",
                        (code, starts, ends)).fetchone()[0]


def test_default_versions_and_custom_times_are_kept_separately(org):
    conn, _, unit, _, _, _, employee, _, _ = org
    starts, old_ends = [480, 780], [720, 1020]
    second_day = MONTH + timedelta(days=1)
    third_day = MONTH + timedelta(days=2)
    old_version = conn.execute("SELECT active_version_id FROM hr.roster_shift_type WHERE code='A'").fetchone()[0]
    assert save(conn, employee, unit, 0, MONTH, 'A', starts, old_ends)["revision"] == 1

    with pytest.raises(CheckViolation), conn.transaction():
        conn.execute("UPDATE hr.roster_shift_type_segment SET end_minute=end_minute+10 WHERE shift_type_version_id=%s", (old_version,))
    with pytest.raises(CheckViolation), conn.transaction():
        publish(conn, 'A', [480, 710], [720, 1020])
    assert conn.execute("SELECT active_version_id FROM hr.roster_shift_type WHERE code='A'").fetchone()[0] == old_version

    new_version = publish(conn, 'A', starts, [720, 1030])
    assert new_version != old_version
    assert save(conn, employee, unit, 1, MONTH, 'A', starts, old_ends, '備註修改')["revision"] == 2
    assert save(conn, employee, unit, 2, second_day, 'A', starts, [720, 1030])["revision"] == 3
    assert save(conn, employee, unit, 3, third_day, 'A', starts, [720, 1040])["revision"] == 4

    stored = conn.execute("""SELECT d.work_date,d.shift_type_version_id,count(s.segment_no)
      FROM hr.roster_day AS d LEFT JOIN hr.roster_shift_segment AS s USING(roster_day_id)
      WHERE d.employee_id=%s GROUP BY d.roster_day_id ORDER BY d.work_date""", (employee,)).fetchall()
    assert stored == [(MONTH, old_version, 0), (second_day, new_version, 0), (third_day, None, 2)]

    submission = submit_person(conn, employee, unit, employee, 4)["submissionId"]
    row = conn.execute("SELECT version_id,snapshot FROM hr.roster_member_submission WHERE submission_id=%s", (submission,)).fetchone()
    version, original = row
    assert [day['segments'][1]['end'] for day in original] == ['17:00', '17:10', '17:20']
    publish(conn, 'A', starts, [720, 1050])
    assert conn.execute("SELECT hr.roster_member_snapshot(%s,%s)", (version, employee)).fetchone()[0] == original


def test_preset_crossing_midnight_is_used_in_overlap_checks(org):
    conn, _, unit, _, _, _, employee, _, _ = org
    publish(conn, 'N', [1320], [1800])
    assert save(conn, employee, unit, 0, MONTH, 'N', [1320], [1800])["revision"] == 1
    next_day = MONTH + timedelta(days=1)
    overlap = save(conn, employee, unit, 1, next_day, 'D', [240], [480])
    assert overlap['status'] == 409

    submission = submit_person(conn, employee, unit, employee, 1)["submissionId"]
    snapshot = conn.execute("SELECT snapshot FROM hr.roster_member_submission WHERE submission_id=%s", (submission,)).fetchone()[0]
    assert snapshot[0]['segments'] == [{'start': '22:00', 'end': '06:00', 'startNextDay': False, 'endNextDay': True}]
