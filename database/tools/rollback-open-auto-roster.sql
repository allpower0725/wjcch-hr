SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Undoes 20270102090000_open_auto_roster_to_all_units: 自動排班 is open to 呼吸照護組 alone again. Settings and drafts stay.
ALTER TABLE hr.roster_auto_setting ADD COLUMN is_open boolean NOT NULL DEFAULT false;
INSERT INTO hr.roster_auto_setting(department_id, is_open)
SELECT d.department_id, true FROM hr.department AS d WHERE d.name = '呼吸照護組' AND d.is_active
ON CONFLICT (department_id) DO UPDATE SET is_open = true;

CREATE OR REPLACE FUNCTION hr.roster_auto_read(p_actor integer, p_unit integer, p_month date, p_history boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_row hr.roster_auto_setting%ROWTYPE;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT s.* INTO v_row FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open;
  IF v_row.department_id IS NULL THEN RETURN jsonb_build_object('open', false); END IF;
  IF p_history IS NOT TRUE THEN RETURN jsonb_build_object('open', true); END IF;
  RETURN jsonb_build_object('open', true, 'revision', v_row.revision, 'setting', v_row.setting,
    'employment', (SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'from', e.hire_date, 'to', e.resign_date)
        ORDER BY e.employee_id), '[]'::jsonb)
      FROM hr.employee AS e WHERE e.department_id = p_unit AND e.employment_status = 'active'),
    'filled', (SELECT r.result FROM hr.roster_auto_run AS r WHERE r.department_id = p_unit AND r.month_start = p_month
      ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_array(d.employee_id, d.work_date,
          coalesce(d.shift_code, CASE d.day_kind WHEN 'work' THEN 'X' ELSE 'OFF' END), t.starts, t.ends) ORDER BY d.employee_id, d.work_date), '[]'::jsonb)
      FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
      JOIN hr.employee AS e ON e.employee_id = d.employee_id AND e.department_id = p_unit AND e.employment_status = 'active'
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(extract(epoch FROM (s.starts_at AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 ORDER BY s.segment_no),
            '[]'::jsonb) AS starts,
          coalesce(jsonb_agg(extract(epoch FROM (s.ends_at AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 ORDER BY s.segment_no),
            '[]'::jsonb) AS ends
        FROM hr.roster_day_segments(d) AS s) AS t
      WHERE v.department_id = p_unit AND v.status = 'effective' AND v.month_start < p_month
        AND v.month_start >= (p_month - interval '6 months')::date));
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_auto_setting_save(p_actor integer, p_unit integer, p_revision integer, p_setting jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_row hr.roster_auto_setting%ROWTYPE;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT s.* INTO v_row FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open FOR UPDATE;
  IF v_row.department_id IS NULL THEN RETURN hr.roster_approval_error(403, '這個單位尚未開放自動排班。'); END IF;
  IF jsonb_typeof(p_setting) IS DISTINCT FROM 'object' THEN RETURN hr.roster_approval_error(422, '請檢查自動排班的單位設定。'); END IF;
  IF v_row.revision IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409, '單位設定已在其他地方更新，請重新開啟自動排班。');
  END IF;
  UPDATE hr.roster_auto_setting AS s SET revision = s.revision + 1, setting = p_setting, updated_by_employee_id = p_actor,
    updated_at = statement_timestamp()
  WHERE s.department_id = p_unit RETURNING s.* INTO v_row;
  RETURN jsonb_build_object('revision', v_row.revision);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_auto_run_save(p_actor integer, p_unit integer, p_month date, p_run jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_run bigint;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open) THEN
    RETURN hr.roster_approval_error(403, '這個單位尚未開放自動排班。');
  END IF;
  INSERT INTO hr.roster_auto_run(department_id, month_start, created_by_employee_id, setting, days_off, kept, result, shortages, solve_ms)
  VALUES (p_unit, p_month, p_actor, p_run->'setting', p_run->'daysOff', p_run->'kept', p_run->'result', p_run->'shortages',
    (p_run->>'milliseconds')::integer)
  RETURNING run_id INTO v_run;
  RETURN jsonb_build_object('runId', v_run::text);
END;
$function$
;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20270102090000_open_auto_roster_to_all_units';
