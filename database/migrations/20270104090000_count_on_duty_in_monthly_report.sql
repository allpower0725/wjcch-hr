SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 月報與月結: 班別統計 also tells how many times each person had 值班, with its times and dates.
-- Someone with none keeps the answer as it was. 統計圖表, access and data do not change.
CREATE OR REPLACE FUNCTION hr.monthly_report(p_actor integer, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  invalid constant jsonb := jsonb_build_object('status', 400, 'error', '查詢的月份有誤。');
  view_ text := p_request->>'view';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  allowed boolean := hr.access_feature_allowed(p_actor, 'monthly_report');
  first_day date;
  last_day date;
  first_month date;
  last_month date;
  picked integer;
  scope integer[];
  listed integer[];
  result jsonb;
BEGIN
  IF view_ = 'access' THEN
    RETURN jsonb_build_object('allowed', allowed);
  END IF;
  IF NOT allowed THEN
    RETURN jsonb_build_object('status', 403, 'error', '您沒有使用月報與月結的權限。');
  END IF;
  IF view_ IS NULL OR view_ NOT IN ('shifts', 'chart') THEN
    RETURN jsonb_build_object('status', 400, 'error', '無法讀取月報與月結。');
  END IF;
  IF coalesce(p_request->>'month', '') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN RETURN invalid; END IF;
  first_day := ((p_request->>'month') || '-01')::date;
  last_day := (first_day + interval '1 month')::date - 1;
  SELECT date_trunc('month', least(today, min(d.work_date))::timestamp)::date,
      date_trunc('month', greatest(today, max(d.work_date))::timestamp)::date
    INTO first_month, last_month
  FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id WHERE v.status = 'effective';
  IF first_day < first_month OR first_day > last_month THEN RETURN invalid; END IF;

  IF p_request->>'unitId' IS NOT NULL THEN
    SELECT d.department_id INTO picked FROM hr.department AS d WHERE d.department_id::text = p_request->>'unitId';
    IF picked IS NULL THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到可查看的單位。');
    END IF;
  END IF;
  scope := ARRAY(
    WITH RECURSIVE below AS (
      SELECT d.department_id FROM hr.department AS d WHERE picked IS NULL OR d.department_id = picked
      UNION
      SELECT d.department_id FROM hr.department AS d JOIN below AS b ON d.parent_id = b.department_id
    )
    SELECT b.department_id FROM below AS b);
  -- The units to choose from: those with staff or with a roster this month, and those above them.
  listed := ARRAY(
    WITH RECURSIVE lineage AS (
      SELECT x.department_id FROM (
        SELECT e.department_id FROM hr.employee AS e WHERE e.employment_status IN ('active', 'on_leave')
        UNION
        SELECT v.department_id FROM hr.roster_version AS v WHERE v.status = 'effective' AND v.month_start = first_day
        UNION
        SELECT picked WHERE picked IS NOT NULL
      ) AS x
      UNION
      SELECT d.parent_id FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.department_id
      WHERE d.parent_id IS NOT NULL
    )
    SELECT l.department_id FROM lineage AS l);

  IF view_ = 'chart' THEN
    RETURN jsonb_build_object('today', today, 'month', to_char(first_day, 'YYYY-MM'),
      'firstMonth', to_char(first_month, 'YYYY-MM'), 'lastMonth', to_char(last_month, 'YYYY-MM'),
      'units', hr.employee_maintenance_units(listed), 'people', hr.monthly_report_people(first_day));
  END IF;

  WITH person AS (
    SELECT e.employee_id, e.employee_no, e.name, e.department_id, e.employment_status = 'on_leave' AS on_leave,
      greatest(first_day, e.hire_date) AS from_day, least(last_day, e.resign_date) AS to_day,
      CASE WHEN e.hire_date > first_day THEN e.hire_date END AS joined,
      CASE WHEN e.resign_date < last_day THEN e.resign_date END AS resigned
    FROM hr.employee AS e
    WHERE coalesce(e.hire_date, first_day) <= last_day AND coalesce(e.resign_date, last_day) >= first_day
  ), absence AS (
    SELECT l AS request, l.employee_id, l.leave_type, l.by_day
    FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
    WHERE l.starts_at < (last_day + 2)::timestamp AT TIME ZONE 'Asia/Taipei'
      AND l.ends_at > first_day::timestamp AT TIME ZONE 'Asia/Taipei'
  ), roster AS (
    SELECT DISTINCT ON (d.employee_id, d.work_date) d AS roster_row, d.employee_id, d.work_date, d.day_kind, d.duty_version_id,
      coalesce(d.shift_code, 'X') AS code, v.department_id,
      coalesce(t.name::text, '自訂工時') AS shift_name, coalesce(t.sort_order, 32767) AS sort_order
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id AND v.status = 'effective'
    JOIN person AS p ON p.employee_id = d.employee_id AND d.work_date BETWEEN p.from_day AND p.to_day
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    ORDER BY d.employee_id, d.work_date, v.effective_at DESC, v.version_id DESC
  ), home AS (
    SELECT DISTINCT ON (r.employee_id) r.employee_id, r.department_id
    FROM roster AS r ORDER BY r.employee_id, r.work_date DESC
  ), calendar AS (
    SELECT h.employee_id, g.day::date AS work_date, coalesce(r.department_id, h.department_id) AS department_id,
      r.roster_row, r.day_kind, r.duty_version_id, r.code, r.shift_name, r.sort_order
    FROM home AS h
    JOIN person AS p ON p.employee_id = h.employee_id
    CROSS JOIN LATERAL generate_series(p.from_day::timestamp, p.to_day::timestamp, interval '1 day') AS g(day)
    LEFT JOIN roster AS r ON r.employee_id = h.employee_id AND r.work_date = g.day::date
  ), timed AS (
    SELECT c.*, s.times, s.worked, a.taken, a.types, coalesce(a.long, false) AS long
    FROM calendar AS c
    LEFT JOIN LATERAL (
      -- Minutes from the midnight the work date starts with, as the rosters are drawn.
      SELECT jsonb_agg(jsonb_build_object(
          'start', extract(epoch FROM x.starts_at - c.work_date::timestamp AT TIME ZONE 'Asia/Taipei')::integer / 60,
          'end', extract(epoch FROM x.ends_at - c.work_date::timestamp AT TIME ZONE 'Asia/Taipei')::integer / 60)
          ORDER BY x.starts_at) AS times,
        range_agg(tstzrange(x.starts_at, x.ends_at)) AS worked
      FROM hr.roster_day_segments(c.roster_row) AS x
    ) AS s ON c.day_kind = 'work'
    LEFT JOIN LATERAL (
      SELECT range_agg(k.taken) AS taken, bool_or(b.by_day) AS long,
        array_agg(DISTINCT b.leave_type ORDER BY b.leave_type) AS types
      FROM absence AS b CROSS JOIN LATERAL (SELECT hr.leave_taken(b.request, c.work_date) AS taken) AS k
      WHERE b.employee_id = c.employee_id AND NOT isempty(k.taken)
        AND (b.by_day OR s.worked && tstzmultirange(k.taken))
    ) AS a ON true
  ), sorted AS (
    SELECT t.*, CASE
        WHEN t.long OR (t.day_kind = 'work' AND t.worked - t.taken = '{}'::tstzmultirange) THEN 'leave'
        WHEN t.day_kind IS NULL THEN 'blank'
        WHEN t.day_kind = 'work' THEN 'shift'
        WHEN t.code = 'L' THEN 'leave'
        WHEN t.code = 'AL' THEN 'annual'
        WHEN t.code = 'CL' THEN 'comp'
        ELSE 'off' END AS counted
    FROM timed AS t
  ), shift AS (
    SELECT x.department_id, x.employee_id, jsonb_agg(jsonb_build_object('code', x.code, 'name', x.shift_name,
        'sort', x.sort_order, 'times', x.times, 'dates', x.dates) ORDER BY x.sort_order, x.code, x.dates->>0) AS shifts
    FROM (
      SELECT s.department_id, s.employee_id, s.code, min(s.shift_name) AS shift_name, min(s.sort_order) AS sort_order,
        coalesce(s.times, '[]'::jsonb) AS times, jsonb_agg(s.work_date ORDER BY s.work_date) AS dates
      FROM sorted AS s WHERE s.counted = 'shift'
      GROUP BY s.department_id, s.employee_id, s.code, coalesce(s.times, '[]'::jsonb)
    ) AS x
    GROUP BY x.department_id, x.employee_id
  ), duty AS (
    -- 值班 counts by the time, on a day off too; leave of the whole shift, or long leave, takes it away.
    SELECT x.department_id, x.employee_id, jsonb_agg(jsonb_build_object('code', x.code, 'name', x.name, 'sort', x.sort_order,
        'times', jsonb_build_array(jsonb_build_object('start', x.start_minute, 'end', x.end_minute)), 'dates', x.dates)
        ORDER BY x.sort_order, x.code, x.dates->>0) AS duties
    FROM (
      SELECT s.department_id, s.employee_id, t.code, t.name, t.sort_order, g.start_minute, g.end_minute,
        jsonb_agg(s.work_date ORDER BY s.work_date) AS dates
      FROM sorted AS s
      JOIN hr.roster_shift_type_version AS v ON v.shift_type_version_id = s.duty_version_id
      JOIN hr.roster_shift_type AS t ON t.shift_type_id = v.shift_type_id
      JOIN hr.roster_shift_type_segment AS g ON g.shift_type_version_id = v.shift_type_version_id
      WHERE NOT (s.counted = 'leave' AND s.types IS NOT NULL)
      GROUP BY s.department_id, s.employee_id, t.shift_type_id, g.start_minute, g.end_minute
    ) AS x
    GROUP BY x.department_id, x.employee_id
  ), row_ AS (
    SELECT s.department_id, s.employee_id,
      jsonb_agg(jsonb_build_object('date', s.work_date, 'types', coalesce(to_jsonb(s.types), '[]'::jsonb))
        ORDER BY s.work_date) FILTER (WHERE s.counted = 'leave') AS leave_days,
      jsonb_agg(s.work_date ORDER BY s.work_date) FILTER (WHERE s.counted = 'annual') AS annual,
      jsonb_agg(s.work_date ORDER BY s.work_date) FILTER (WHERE s.counted = 'comp') AS comp,
      jsonb_agg(s.work_date ORDER BY s.work_date) FILTER (WHERE s.counted = 'off') AS off,
      jsonb_agg(s.work_date ORDER BY s.work_date) FILTER (WHERE s.counted = 'blank') AS blank
    FROM sorted AS s
    WHERE s.department_id = ANY(scope)
    GROUP BY s.department_id, s.employee_id
  )
  SELECT jsonb_build_object(
    'groups', coalesce((
      SELECT jsonb_agg(jsonb_build_object('unitId', g.department_id, 'unit', d.name, 'people', g.people)
        ORDER BY d.name, g.department_id)
      FROM (
        SELECT r.department_id, jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'employeeNo', p.employee_no,
            'name', p.name, 'joined', p.joined, 'resigned', p.resigned, 'shifts', coalesce(s.shifts, '[]'::jsonb),
            'leave', coalesce(r.leave_days, '[]'::jsonb), 'annual', coalesce(r.annual, '[]'::jsonb),
            'comp', coalesce(r.comp, '[]'::jsonb), 'off', coalesce(r.off, '[]'::jsonb),
            'blank', coalesce(r.blank, '[]'::jsonb))
            || CASE WHEN u.duties IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('duties', u.duties) END
            ORDER BY p.employee_no, p.employee_id) AS people
        FROM row_ AS r
        JOIN person AS p ON p.employee_id = r.employee_id
        LEFT JOIN shift AS s ON s.employee_id = r.employee_id AND s.department_id = r.department_id
        LEFT JOIN duty AS u ON u.employee_id = r.employee_id AND u.department_id = r.department_id
        GROUP BY r.department_id
      ) AS g
      JOIN hr.department AS d ON d.department_id = g.department_id), '[]'::jsonb),
    'unrostered', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'employeeNo', p.employee_no, 'name', p.name,
          'unit', d.name, 'onLeave', p.on_leave, 'longLeave', EXISTS (SELECT 1 FROM absence AS b
            WHERE b.employee_id = p.employee_id AND b.by_day)) ORDER BY p.employee_no, p.employee_id)
      FROM person AS p JOIN hr.department AS d ON d.department_id = p.department_id
      WHERE p.department_id = ANY(scope) AND NOT EXISTS (SELECT 1 FROM home AS h WHERE h.employee_id = p.employee_id)
    ), '[]'::jsonb))
  INTO result;

  RETURN jsonb_build_object('today', today, 'month', to_char(first_day, 'YYYY-MM'),
    'firstMonth', to_char(first_month, 'YYYY-MM'), 'lastMonth', to_char(last_month, 'YYYY-MM'),
    'unitId', picked, 'units', hr.employee_maintenance_units(listed)) || result;
END;
$function$
;

RESET ROLE;
