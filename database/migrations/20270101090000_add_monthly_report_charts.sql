SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 月報與月結: 統計圖表, everyone's hours, lateness, overtime and remaining leave in a month, for charts by unit and by person.
-- * hr.monthly_report_people is new and only reads; web roles cannot call it.
-- * hr.monthly_report answers the new view 'chart' with it. Its other views and hr.my_monthly_report are unchanged.
-- No table, column, index, constraint, view or trigger is added. One row changes: the description of the feature.

-- Everyone who was in service during the month or is today, one object each:
--   hourly: 計時 staff, whose hours are shown and never averaged;
--   month: null for people not in service that month, otherwise
--     unitId: the unit whose roster holds their last rostered day of the month, or their own unit without one;
--     joined, resigned: the date of either inside the month; onLeave: 留職停薪 now; longLeave: approved 長假 in the month;
--     rostered, workMinutes, leaveMinutes: whether an effective roster holds a day of theirs, its hours as 月結時數 counts
--       them (a shift past midnight is shared between the months by the clock) and the approved leave inside them;
--     punch: 'exempt' without a duty to punch, 'none' without an account, null otherwise; judged, lateCount, lateMinutes:
--       clock-ins decided, those of them late and by how much, as 打卡紀錄 judges them, after breaks as well;
--     overtimeComp, overtimePay: minutes recognised from the punches of approved overtime, by what it is exchanged for;
--   balance: null for people no longer or not yet in service, otherwise their own unitId, annualMinutes (null without an
--     opening balance) and compMinutes, as of today whatever the month.
CREATE FUNCTION hr.monthly_report_people(p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  WITH span AS (
    SELECT p_month AS first_day, (p_month + interval '1 month')::date - 1 AS last_day,
      (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date AS today
  ), person AS (
    SELECT e.*, coalesce(t.name = '計時', false) AS hourly, w.first_day, w.last_day,
      coalesce(e.hire_date, w.first_day) <= w.last_day AND coalesce(e.resign_date, w.last_day) >= w.first_day AS in_month,
      e.employment_status <> 'resigned' AND coalesce(e.hire_date, w.today) <= w.today
        AND coalesce(e.resign_date, w.today) >= w.today AS in_service
    FROM hr.employee AS e
    CROSS JOIN span AS w
    LEFT JOIN hr.employment_type AS t ON t.employment_type_id = e.employment_type_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'employeeNo', p.employee_no, 'name', p.name,
      'hourly', p.hourly, 'month', m.numbers, 'balance', b.numbers) ORDER BY p.employee_no, p.employee_id), '[]'::jsonb)
  FROM person AS p
  LEFT JOIN LATERAL (
    SELECT jsonb_build_object('unitId', coalesce(h.department_id, p.department_id),
      'joined', CASE WHEN p.hire_date > p.first_day THEN p.hire_date END,
      'resigned', CASE WHEN p.resign_date < p.last_day THEN p.resign_date END,
      'onLeave', p.employment_status = 'on_leave',
      'longLeave', EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
        WHERE l.employee_id = p.employee_id AND l.by_day
          AND l.starts_at < (p.last_day + 1)::timestamp AT TIME ZONE 'Asia/Taipei'
          AND l.ends_at > p.first_day::timestamp AT TIME ZONE 'Asia/Taipei'),
      'rostered', h.department_id IS NOT NULL, 'workMinutes', s.work, 'leaveMinutes', s.leave,
      'punch', CASE WHEN NOT p.attendance_required THEN 'exempt' WHEN NOT c.has_account THEN 'none' END,
      'judged', c.judged, 'lateCount', c.late, 'lateMinutes', c.minutes,
      'overtimeComp', o.comp, 'overtimePay', o.pay) AS numbers
    FROM (SELECT 1) AS one
    LEFT JOIN LATERAL (
      SELECT v.department_id
      FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p.employee_id AND v.status = 'effective'
        AND d.work_date BETWEEN greatest(p.first_day, p.hire_date) AND least(p.last_day, p.resign_date)
      ORDER BY d.work_date DESC, v.effective_at DESC, v.version_id DESC LIMIT 1
    ) AS h ON true
    CROSS JOIN LATERAL (
      SELECT round(coalesce(sum(extract(epoch FROM upper(x.span) - lower(x.span))), 0) / 60)::integer AS work,
        round(coalesce(sum(k.seconds), 0) / 60)::integer AS leave
      FROM hr.employee_month_shifts(p.employee_id, p.first_day) AS x
      CROSS JOIN LATERAL (
        -- Leave of one person never overlaps, so its parts add up.
        SELECT sum(extract(epoch FROM upper(y.part) - lower(y.part))) AS seconds
        FROM hr.leave_request AS l
        JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
        CROSS JOIN LATERAL (SELECT x.span * hr.leave_taken(l, x.work_date) AS part) AS y
        WHERE l.employee_id = p.employee_id AND NOT isempty(y.part)
      ) AS k
      WHERE x.work_date BETWEEN coalesce(p.hire_date, x.work_date) AND coalesce(p.resign_date, x.work_date)
    ) AS s
    CROSS JOIN LATERAL (
      SELECT (t.shifts->>'hasAccount')::boolean AS has_account, n.judged, n.late, n.minutes
      FROM (SELECT hr.attendance_shifts(p.employee_id, p.first_day, p.last_day) AS shifts) AS t
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE i.point->>'state' IN ('ok', 'late')) AS judged,
          count(*) FILTER (WHERE i.point->>'state' = 'late') AS late,
          coalesce(sum((i.point->>'minutes')::integer) FILTER (WHERE i.point->>'state' = 'late'), 0) AS minutes
        FROM jsonb_array_elements(t.shifts->'days') AS d(day)
        CROSS JOIN LATERAL (
          SELECT d.day->'shift'->'in' AS point
          UNION ALL
          SELECT r.break_->'in' FROM jsonb_array_elements(d.day->'shift'->'breaks') AS r(break_)
        ) AS i
        WHERE p.attendance_required
      ) AS n
    ) AS c
    CROSS JOIN LATERAL (
      SELECT coalesce(sum((r.result->>'minutes')::integer) FILTER (WHERE q.compensation = 'comp_leave'), 0) AS comp,
        coalesce(sum((r.result->>'minutes')::integer) FILTER (WHERE q.compensation = 'pay'), 0) AS pay
      FROM hr.overtime_request AS q
      JOIN hr.approval_case AS a ON a.case_id = q.case_id AND a.status = 'approved'
      CROSS JOIN LATERAL hr.overtime_results(p.employee_id, q.work_date, q.work_date, NULL) AS r
      WHERE q.employee_id = p.employee_id AND q.work_date BETWEEN p.first_day AND p.last_day AND r.case_id = q.case_id
    ) AS o
  ) AS m ON p.in_month
  LEFT JOIN LATERAL (
    SELECT jsonb_build_object('unitId', p.department_id,
      'annualMinutes', (hr.annual_leave_balance(p.employee_id)->>'balanceMinutes')::integer,
      'compMinutes', (hr.comp_leave_balance(p.employee_id)->>'balanceMinutes')::integer) AS numbers
  ) AS b ON p.in_service
  WHERE p.in_month OR p.in_service
$function$;

-- { view: 'chart', month, unitId? }: everyone's numbers of the month as hr.monthly_report_people gives them, always of the
-- whole hospital, so the page changes units without asking again. A unitId only has to exist, and is listed among the units.
-- The other views, as before:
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
CREATE OR REPLACE FUNCTION hr.monthly_report(p_actor integer, p_request jsonb)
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

DO $permissions$
DECLARE
  principal text;
BEGIN
  REVOKE ALL ON FUNCTION hr.monthly_report_people(date) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.monthly_report_people(date) FROM %I', principal);
  END LOOP;
END;
$permissions$;

UPDATE hr.access_feature SET description = '查看全院同仁每月的班別統計與圖表，並匯出班別統計' WHERE feature_key = 'monthly_report';

RESET ROLE;
