-- Import the surveyed unit shift types (班表對應時間, 2026-12) as each unit's own list.
-- Run once, after 20261204135542_add_unit_shift_types, in one transaction as the database owner.
-- Every unit name must match exactly one active department, and none of them may have shift types yet;
-- otherwise the whole import stops. Undo with unseed-unit-shift-types-2026-12.sql.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

DO $seed$
DECLARE
  seed constant jsonb := $json$[
    {"unit": "病房組", "code": "D", "name": "D班", "starts": [480], "ends": [960]},
    {"unit": "病房組", "code": "E", "name": "E班", "starts": [960], "ends": [1440]},
    {"unit": "病房組", "code": "N", "name": "N班", "starts": [0], "ends": [480]},
    {"unit": "病房組", "code": "D8", "name": "D8", "starts": [480], "ends": [960]},
    {"unit": "病房組", "code": "N8", "name": "N8", "starts": [960], "ends": [1920]},
    {"unit": "護理安養組", "code": "D8", "name": "D8", "starts": [480], "ends": [1200]},
    {"unit": "護理安養組", "code": "N8", "name": "N8", "starts": [1200], "ends": [1920]},
    {"unit": "門診組", "code": "A", "name": "A班", "starts": [480, 840], "ends": [720, 1080]},
    {"unit": "門診組", "code": "D", "name": "D班", "starts": [480], "ends": [960]},
    {"unit": "門診組", "code": "B", "name": "B班", "note": "中間需打卡", "starts": [480, 1080], "ends": [720, 1320]},
    {"unit": "門診組", "code": "C", "name": "C班", "starts": [840], "ends": [1320]},
    {"unit": "門診組", "code": "PM", "name": "PM", "starts": [1080], "ends": [1320]},
    {"unit": "門診組", "code": "AM", "name": "AM", "starts": [1080], "ends": [1320]},
    {"unit": "門診組", "code": "P:6-10", "name": "P:6-10", "starts": [1080], "ends": [1320]},
    {"unit": "呼吸照護組", "code": "D", "name": "D班", "starts": [480], "ends": [960]},
    {"unit": "呼吸照護組", "code": "E", "name": "E班", "starts": [960], "ends": [1440]},
    {"unit": "呼吸照護組", "code": "N", "name": "N班", "starts": [0], "ends": [480]},
    {"unit": "呼吸照護組", "code": "D8", "name": "D8", "starts": [480], "ends": [1200]},
    {"unit": "呼吸照護組", "code": "N8", "name": "N8", "starts": [1200], "ends": [1920]},
    {"unit": "呼吸照護組", "code": "A", "name": "A班", "starts": [480, 780], "ends": [720, 1020]},
    {"unit": "呼吸照護組", "code": "PM", "name": "PM", "starts": [780], "ends": [1020]},
    {"unit": "呼吸照護組", "code": "AM", "name": "AM", "starts": [480], "ends": [720]},
    {"unit": "呼吸照護組", "code": "B3", "name": "B3", "starts": [480], "ends": [1200]},
    {"unit": "呼吸照護組", "code": "NB", "name": "NB", "starts": [1200], "ends": [1920]},
    {"unit": "小兒組", "code": "A", "name": "A班", "starts": [480, 780], "ends": [720, 1020]},
    {"unit": "小兒組", "code": "B", "name": "B班", "note": "中間需打卡", "starts": [480, 1020], "ends": [720, 1260]},
    {"unit": "小兒組", "code": "C", "name": "C班", "starts": [780], "ends": [1260]},
    {"unit": "小兒組", "code": "P:5-9", "name": "P:5-9", "starts": [1020], "ends": [1260]},
    {"unit": "小兒組", "code": "AM", "name": "AM", "starts": [780], "ends": [1020]},
    {"unit": "小兒組", "code": "PM", "name": "PM", "starts": [480], "ends": [720]},
    {"unit": "放射科", "code": "A", "name": "A班", "starts": [510, 840], "ends": [750, 1080]},
    {"unit": "放射科", "code": "B", "name": "B班", "starts": [1050], "ends": [1290]},
    {"unit": "放射科", "code": "C", "name": "C班", "starts": [510, 810], "ends": [750, 1290]},
    {"unit": "放射科", "code": "D", "name": "D班", "starts": [510], "ends": [750]},
    {"unit": "放射科", "code": "E", "name": "E班", "starts": [510, 810], "ends": [750, 1050]}
  ]$json$;
  problem text;
  item record;
  new_id bigint;
BEGIN
  SELECT string_agg(s.unit, '、') INTO problem
  FROM (SELECT DISTINCT entry->>'unit' AS unit FROM jsonb_array_elements(seed) AS entry) AS s
  WHERE (SELECT count(*) FROM hr.department AS d WHERE d.name=s.unit AND d.is_active) <> 1;
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'Each unit must match exactly one active department: %', problem;
  END IF;

  SELECT string_agg(DISTINCT d.name, '、') INTO problem
  FROM jsonb_array_elements(seed) AS entry
  JOIN hr.department AS d ON d.name=entry->>'unit' AND d.is_active
  JOIN hr.roster_shift_type AS t ON t.department_id=d.department_id;
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'These units already have their own shift types: %', problem;
  END IF;

  FOR item IN
    SELECT d.department_id, s.code, s.name, s.note, s.starts, s.ends,
      row_number() OVER (PARTITION BY d.department_id ORDER BY e.position) AS position
    FROM jsonb_array_elements(seed) WITH ORDINALITY AS e(entry, position)
    CROSS JOIN LATERAL jsonb_to_record(e.entry) AS s(unit text, code text, name text, note text, starts integer[], ends integer[])
    JOIN hr.department AS d ON d.name=s.unit AND d.is_active
    ORDER BY e.position
  LOOP
    INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order,note,updated_at)
    VALUES (item.department_id, item.code, item.name, 'work', item.position*10, item.note, statement_timestamp())
    RETURNING shift_type_id INTO new_id;
    PERFORM hr.roster_publish_shift_type_version(new_id, item.starts, item.ends, NULL);
  END LOOP;
END;
$seed$;

RESET ROLE;
