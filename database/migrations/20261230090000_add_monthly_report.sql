SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 月報與月結, first step: 班別統計, how many of each shift everyone has in a month, for the whole hospital.
-- * The feature monthly_report is open to hospital managers and system administrators, or to people granted it.
-- * hr.monthly_report counts from the effective rosters; hr.my_monthly_report is the page's entry for the actual sign-in,
--   never for an administrator's identity switch.
-- Both functions only read. No table, column, index, constraint, view or trigger is added and no existing row changes.

INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant, sort_order)
VALUES ('monthly_report', '月報與月結', '查看與匯出全院同仁每月的班別統計', ARRAY['executive', 'admin'], true, 50);

-- { view: 'access' }: { allowed }.
-- { view: 'shifts', month, unitId? }: the month's effective rosters, by the unit each roster belongs to, or those of one
-- unit with the units below it. Each person has the dates of
--   shifts: by code and by the times actually rostered. A shift belongs to the date it starts on, counts once however it
--     was punched, and counts for whoever holds it now, so 調班 and 代班 need nothing more;
--   leave: shifts approved leave takes throughout, every date of 長假, and days rostered as 請假;
--   annual, comp, off: days rostered as 特休假, 補休假 and any other day off;
--   blank: dates without a rostered day, kept with the unit of the person's last rostered day.
-- Only dates in service count, so someone who left during the month is listed up to that day. unrostered: people of the
-- units without any effective day in the month. firstMonth and lastMonth: the months with an effective roster, and this one.
CREATE FUNCTION hr.monthly_report(p_actor integer, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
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
  IF view_ IS DISTINCT FROM 'shifts' THEN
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
    SELECT DISTINCT ON (d.employee_id, d.work_date) d AS roster_row, d.employee_id, d.work_date, d.day_kind,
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
      r.roster_row, r.day_kind, r.code, r.shift_name, r.sort_order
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
            'blank', coalesce(r.blank, '[]'::jsonb)) ORDER BY p.employee_no, p.employee_id) AS people
        FROM row_ AS r
        JOIN person AS p ON p.employee_id = r.employee_id
        LEFT JOIN shift AS s ON s.employee_id = r.employee_id AND s.department_id = r.department_id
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
$function$;

CREATE FUNCTION hr.my_monthly_report(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.monthly_report(viewer, p_request);
END;
$function$;

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY['hr.monthly_report(integer, jsonb)', 'hr.my_monthly_report(bytea, jsonb)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_monthly_report(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
