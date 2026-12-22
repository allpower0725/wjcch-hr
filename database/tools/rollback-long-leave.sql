-- Compensating script for 20261222140000_add_long_leave.
-- Run as the database owner in one transaction (psql -1), after moving the web back to a deployment without 長假.
-- It puts back the functions as they were, drops the four new ones, and drops hr.leave_request.by_day with its checks.
-- It refuses to run while any 長假 is on file, whatever its status, since the old table cannot hold it; settle those
-- first. Nothing else is deleted.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

LOCK TABLE hr.leave_request IN ACCESS EXCLUSIVE MODE;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM hr.leave_request WHERE by_day) THEN
    RAISE EXCEPTION 'A 長假 is on file, which the old table cannot hold; settle it before rolling back.';
  END IF;
END;
$check$;

CREATE OR REPLACE FUNCTION hr.attendance_shifts(p_employee integer, p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH person AS (
    SELECT e.employee_id, e.attendance_required,
      greatest(p_from, e.hire_date) AS first_day, least(p_to, e.resign_date) AS last_day
    FROM hr.employee AS e
    WHERE e.employee_id = p_employee
  ), account AS (
    SELECT m.punch_device_id, m.device_user_no
    FROM hr.employee_device_mapping AS m
    WHERE m.employee_id = p_employee
  ), sync AS (
    -- The time up to which every active device holding one of the employee's accounts has reported; none without such
    -- a device, and the beginning of time while one of them has never reported.
    SELECT EXISTS (SELECT 1 FROM account) AS has_account,
      (SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_and(d.last_seen_at IS NOT NULL) THEN min(d.last_seen_at)
          ELSE '-infinity' END
        FROM hr.punch_device AS d
        WHERE d.is_active AND d.punch_device_id IN (SELECT a.punch_device_id FROM account AS a)) AS synced_at
  ), fix AS (
    -- 補打卡 by the work date of the shift it corrects: the approved time of each end, and the case still being approved
    -- for it. Cases on a date that is no longer a work day find no shift and change nothing.
    SELECT c.work_date,
      (array_agg(c.in_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.in_at IS NOT NULL))[1] AS in_at,
      (array_agg(c.out_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.out_at IS NOT NULL))[1]
        AS out_at,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.in_at IS NOT NULL))[1]
        AS in_case,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.out_at IS NOT NULL))[1]
        AS out_case
    FROM hr.punch_correction AS c
    JOIN hr.approval_case AS a ON a.case_id = c.case_id
    CROSS JOIN person AS p
    WHERE c.employee_id = p_employee AND c.work_date BETWEEN p.first_day AND p.last_day
      AND a.status IN ('submitted', 'approved')
    GROUP BY c.work_date
  ), roster AS (
    -- One day beyond each end of the range as well, so a neighbouring shift keeps its own punches.
    SELECT DISTINCT ON (d.work_date) d AS roster_row, d.roster_day_id, d.work_date, d.day_kind, d.shift_code,
      t.name::text AS shift_name
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    CROSS JOIN person AS p
    WHERE d.employee_id = p_employee AND v.status = 'effective'
      AND d.work_date BETWEEN p.first_day - 1 AND p.last_day + 1
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ), shift AS (
    SELECT r.roster_day_id, r.work_date, r.day_kind, r.shift_code, r.shift_name, g.segments, g.starts_at, g.ends_at,
      g.worked
    FROM roster AS r
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('start', s.starts_at, 'end', s.ends_at) ORDER BY s.segment_no) AS segments,
        min(s.starts_at) AS starts_at, max(s.ends_at) AS ends_at, range_agg(tstzrange(s.starts_at, s.ends_at)) AS worked
      FROM hr.roster_day_segments(r.roster_row) AS s
      WHERE r.day_kind = 'work'
    ) AS g
  ), absence AS (
    -- 請假 being approved or approved that meets a shift's work segments: what is taken, what is asked and what is left.
    SELECT s.roster_day_id,
      s.worked * coalesce(range_agg(tstzrange(l.starts_at, l.ends_at)) FILTER (WHERE a.status = 'approved'),
        '{}'::tstzmultirange) AS approved,
      s.worked - coalesce(range_agg(tstzrange(l.starts_at, l.ends_at)) FILTER (WHERE a.status = 'approved'),
        '{}'::tstzmultirange) AS remaining,
      s.worked - coalesce(range_agg(tstzrange(l.starts_at, l.ends_at)), '{}'::tstzmultirange) AS unasked,
      array_agg(DISTINCT l.leave_type ORDER BY l.leave_type) FILTER (WHERE a.status = 'approved') AS types,
      array_agg(a.case_id::text ORDER BY a.case_id) FILTER (WHERE a.status = 'submitted') AS pending
    FROM shift AS s
    JOIN hr.leave_request AS l ON l.employee_id = p_employee
      AND s.worked && tstzmultirange(tstzrange(l.starts_at, l.ends_at))
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    GROUP BY s.roster_day_id, s.worked
  ), timed AS (
    SELECT s.roster_day_id, s.work_date, s.starts_at, s.ends_at,
      lag(s.ends_at) OVER w AS previous_end, lead(s.starts_at) OVER w AS next_start
    FROM shift AS s
    CROSS JOIN person AS p
    WHERE s.starts_at IS NOT NULL AND p.attendance_required
    WINDOW w AS (ORDER BY s.starts_at)
  ), window_ AS (
    -- Partial approved leave judges the shift by the time left; leave throughout leaves nothing to judge.
    SELECT t.roster_day_id, t.work_date, t.starts_at AS shift_start,
      coalesce(lower(b.remaining), t.starts_at) AS starts_at, coalesce(upper(b.remaining), t.ends_at) AS ends_at,
      coalesce(b.remaining = '{}'::tstzmultirange, false) AS on_leave,
      -- Where the windows of neighbouring shifts overlap, a punch in the overlap goes to the nearer shift.
      CASE WHEN t.previous_end IS NULL THEN t.starts_at - interval '2 hours'
        ELSE greatest(t.starts_at - interval '2 hours',
          least(t.previous_end + interval '4 hours', t.previous_end + (t.starts_at - t.previous_end) / 2))
      END AS opens_at,
      CASE WHEN t.next_start IS NULL THEN t.ends_at + interval '4 hours'
        ELSE least(t.ends_at + interval '4 hours',
          greatest(t.next_start - interval '2 hours', t.ends_at + (t.next_start - t.ends_at) / 2))
      END AS closes_at,
      t.ends_at + interval '30 minutes' AS judged_at,
      coalesce(lower(b.remaining), t.starts_at)
        + (coalesce(upper(b.remaining), t.ends_at) - coalesce(lower(b.remaining), t.starts_at)) / 2 AS middle
    FROM timed AS t
    LEFT JOIN absence AS b ON b.roster_day_id = t.roster_day_id
  ), punch AS (
    SELECT r.raw_punch_id, r.punched_at, w.roster_day_id, w.work_date
    FROM hr.raw_punch AS r
    JOIN account AS a ON a.punch_device_id = r.punch_device_id AND a.device_user_no = r.device_user_no
    CROSS JOIN person AS p
    LEFT JOIN window_ AS w ON r.punched_at >= w.opens_at AND r.punched_at < w.closes_at
    WHERE r.punched_at >= (p.first_day - 2)::timestamp AT TIME ZONE 'Asia/Taipei'
      AND r.punched_at < (p.last_day + 3)::timestamp AT TIME ZONE 'Asia/Taipei'
  ), claimed AS (
    SELECT w.roster_day_id, w.work_date, w.starts_at, w.ends_at, w.middle, w.on_leave, c.n, c.first_at, c.last_at,
      c.first_id, c.last_id, date_trunc('minute', c.first_at) AS first_min, date_trunc('minute', c.last_at) AS last_min,
      CASE WHEN now() < w.shift_start THEN 'upcoming' WHEN now() < w.judged_at THEN 'open'
        WHEN y.synced_at < w.judged_at THEN 'syncing' ELSE 'closed' END AS phase
    FROM window_ AS w
    CROSS JOIN sync AS y
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, min(u.punched_at) AS first_at, max(u.punched_at) AS last_at,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at, u.raw_punch_id))[1] AS first_id,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at DESC, u.raw_punch_id DESC))[1] AS last_id
      FROM punch AS u
      WHERE u.roster_day_id = w.roster_day_id
    ) AS c
  ), paired AS (
    SELECT c.*,
      CASE WHEN c.n = 0 OR c.on_leave OR c.first_min >= c.ends_at THEN NULL
        WHEN c.n = 1 AND c.first_min > c.starts_at THEN CASE WHEN c.first_min < c.middle THEN c.first_id END
        ELSE c.first_id
      END AS in_id,
      CASE WHEN c.n = 0 OR c.on_leave OR c.last_min <= c.starts_at THEN NULL
        WHEN c.n = 1 AND c.last_min < c.ends_at THEN CASE WHEN c.last_min >= c.middle THEN c.last_id END
        WHEN c.phase <> 'closed' THEN CASE WHEN c.last_min >= c.ends_at THEN c.last_id END
        ELSE c.last_id
      END AS out_id
    FROM claimed AS c
  ), judged AS (
    -- An approved correction decides its end; the punch judged for that end before becomes an extra punch.
    SELECT p.roster_day_id, p.phase,
      CASE WHEN f.in_at IS NULL THEN p.in_id END AS in_id,
      CASE WHEN f.out_at IS NULL THEN p.out_id END AS out_id,
      CASE
        WHEN p.on_leave THEN NULL
        WHEN f.in_at IS NOT NULL THEN jsonb_build_object('at', f.in_at, 'corrected', true,
          'punchedAt', CASE WHEN p.in_id IS NOT NULL THEN p.first_at END,
          'state', CASE WHEN f.in_at > p.starts_at THEN 'late' ELSE 'ok' END,
          'minutes', CASE WHEN f.in_at > p.starts_at THEN extract(epoch FROM f.in_at - p.starts_at)::integer / 60 END)
        WHEN p.in_id IS NOT NULL THEN jsonb_build_object('at', p.first_at,
          'state', CASE WHEN p.first_min > p.starts_at THEN 'late' ELSE 'ok' END,
          'minutes', CASE WHEN p.first_min > p.starts_at THEN extract(epoch FROM p.first_min - p.starts_at)::integer / 60 END)
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END || CASE WHEN f.in_case IS NOT NULL THEN jsonb_build_object('pendingCaseId', f.in_case::text)
        ELSE '{}'::jsonb END AS clock_in,
      CASE
        WHEN p.on_leave THEN NULL
        WHEN f.out_at IS NOT NULL THEN jsonb_build_object('at', f.out_at, 'corrected', true,
          'punchedAt', CASE WHEN p.out_id IS NOT NULL THEN p.last_at END,
          'state', CASE WHEN f.out_at < p.ends_at THEN 'early' ELSE 'ok' END,
          'minutes', CASE WHEN f.out_at < p.ends_at THEN extract(epoch FROM p.ends_at - f.out_at)::integer / 60 END)
        WHEN p.out_id IS NOT NULL THEN jsonb_build_object('at', p.last_at,
          'state', CASE WHEN p.last_min < p.ends_at THEN 'early' ELSE 'ok' END,
          'minutes', CASE WHEN p.last_min < p.ends_at THEN extract(epoch FROM p.ends_at - p.last_min)::integer / 60 END)
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END || CASE WHEN f.out_case IS NOT NULL THEN jsonb_build_object('pendingCaseId', f.out_case::text)
        ELSE '{}'::jsonb END AS clock_out
    FROM paired AS p
    CROSS JOIN sync AS y
    LEFT JOIN fix AS f ON f.work_date = p.work_date
  ), day_shift AS (
    SELECT s.work_date AS on_date, jsonb_strip_nulls(jsonb_build_object('kind', s.day_kind, 'code', s.shift_code,
        'name', s.shift_name, 'segments', s.segments, 'start', s.starts_at, 'end', s.ends_at, 'phase', j.phase,
        'in', j.clock_in, 'out', j.clock_out,
        'leave', CASE WHEN b.roster_day_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'approved', CASE WHEN b.approved <> '{}'::tstzmultirange THEN jsonb_build_object(
            'minutes', (SELECT sum(extract(epoch FROM upper(x) - lower(x)))::integer / 60 FROM unnest(b.approved) AS x),
            'whole', b.remaining = '{}'::tstzmultirange, 'types', to_jsonb(b.types)) END,
          'pending', CASE WHEN b.pending IS NOT NULL THEN jsonb_build_object('caseIds', to_jsonb(b.pending),
            'whole', b.unasked = '{}'::tstzmultirange) END)) END)) AS shift
    FROM shift AS s
    LEFT JOIN judged AS j ON j.roster_day_id = s.roster_day_id
    LEFT JOIN absence AS b ON b.roster_day_id = s.roster_day_id
  ), day_punch AS (
    SELECT coalesce(u.work_date, (u.punched_at AT TIME ZONE 'Asia/Taipei')::date) AS on_date,
      jsonb_agg(jsonb_build_object('at', u.punched_at,
        'role', CASE u.raw_punch_id WHEN j.in_id THEN 'in' WHEN j.out_id THEN 'out' ELSE 'extra' END)
        ORDER BY u.punched_at, u.raw_punch_id) AS punches
    FROM punch AS u
    LEFT JOIN judged AS j ON j.roster_day_id = u.roster_day_id
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'hasAccount', y.has_account,
    'exempt', NOT p.attendance_required,
    'syncedAt', CASE WHEN isfinite(y.synced_at) THEN y.synced_at END,
    'days', coalesce((
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('date', d.on_date, 'shift', s.shift,
          'punches', coalesce(u.punches, '[]'::jsonb))) ORDER BY d.on_date)
      FROM (SELECT on_date FROM day_shift UNION SELECT on_date FROM day_punch) AS d
      LEFT JOIN day_shift AS s ON s.on_date = d.on_date
      LEFT JOIN day_punch AS u ON u.on_date = d.on_date
      WHERE d.on_date BETWEEN p.first_day AND p.last_day), '[]'::jsonb))
  FROM person AS p
  CROSS JOIN sync AS y
$function$;

CREATE OR REPLACE FUNCTION hr.attendance_month(p_employee integer, p_month date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  hired date;
  earliest date;
  latest date;
  last_month date;
  today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := (date_trunc('month', now() AT TIME ZONE 'Asia/Taipei'))::date;
BEGIN
  -- The last month worth opening: this month, or the month of the latest effective roster day when that is later.
  SELECT max(d.work_date) INTO latest FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = p_employee AND v.status = 'effective';
  last_month := greatest(this_month, date_trunc('month', latest::timestamp)::date);
  IF p_month IS NULL OR extract(day FROM p_month) <> 1 OR p_month < DATE '2000-01-01' OR p_month > last_month THEN
    RETURN jsonb_build_object('status', 400, 'error', '查詢的月份有誤。');
  END IF;

  -- The first month worth opening: the earliest punch or effective roster day, but not before the hire date.
  SELECT e.hire_date INTO hired FROM hr.employee AS e WHERE e.employee_id = p_employee;
  SELECT least(
    (SELECT min(r.punched_at AT TIME ZONE 'Asia/Taipei')::date FROM hr.raw_punch AS r
      JOIN hr.employee_device_mapping AS m ON m.punch_device_id = r.punch_device_id AND m.device_user_no = r.device_user_no
      WHERE m.employee_id = p_employee),
    (SELECT min(d.work_date) FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p_employee AND v.status = 'effective')) INTO earliest;

  RETURN jsonb_build_object(
    'month', to_char(p_month, 'YYYY-MM'),
    'today', today,
    'firstMonth', to_char(least(this_month, date_trunc('month', CASE WHEN earliest IS NULL THEN today
      ELSE greatest(earliest, hired) END::timestamp)::date), 'YYYY-MM'),
    'lastMonth', to_char(last_month, 'YYYY-MM')
  ) || hr.attendance_shifts(p_employee, p_month, (p_month + interval '1 month')::date - 1);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.employee_month_minutes(p_employee integer, p_month date, p_except bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH spans AS (SELECT s.span FROM hr.employee_month_spans(p_employee, p_month) AS s(span))
  SELECT jsonb_build_object(
    'workMinutes', (SELECT round(coalesce(sum(extract(epoch FROM upper(span) - lower(span))), 0) / 60) FROM spans)::integer,
    'leaveMinutes', (
      SELECT round(coalesce(sum(extract(epoch FROM upper(o.part) - lower(o.part))), 0) / 60)
      FROM hr.leave_request AS l
      JOIN hr.approval_case AS a ON a.case_id = l.case_id
      CROSS JOIN spans AS s
      CROSS JOIN LATERAL (SELECT s.span * tstzrange(l.starts_at, l.ends_at) AS part) AS o
      WHERE l.employee_id = p_employee AND a.status = 'approved' AND a.case_id IS DISTINCT FROM p_except
        AND NOT isempty(o.part)
    )::integer)
$function$;

CREATE OR REPLACE FUNCTION hr.case_month_hours(p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH c AS (
    SELECT a.employee_id AS applicant, a.status, l.starts_at, l.ends_at, hr.roster_case_changes(a.case_id) AS changes
    FROM hr.approval_case AS a LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
    WHERE a.case_id = p_case
  ), moves AS (
    SELECT (x.item->>'employeeId')::integer AS employee_id, side.sign,
      tstzrange((g.segment->>'start')::timestamptz, (g.segment->>'end')::timestamptz) AS span
    FROM c
    CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    CROSS JOIN LATERAL (VALUES (-1, x.item->'before'), (1, x.item->'after')) AS side(sign, day)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN side.day->>'kind' = 'work' THEN side.day->'segments' ELSE '[]'::jsonb END) AS g(segment)
  ), months AS (
    SELECT c.applicant AS employee_id, m.month::date AS month
    FROM c CROSS JOIN LATERAL generate_series(date_trunc('month', c.starts_at AT TIME ZONE 'Asia/Taipei'),
      date_trunc('month', (c.ends_at - interval '1 microsecond') AT TIME ZONE 'Asia/Taipei'), interval '1 month') AS m(month)
    WHERE c.starts_at IS NOT NULL
    UNION
    SELECT (x.item->>'employeeId')::integer, date_trunc('month', (x.item->>'date')::date)::date
    FROM c CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    UNION
    SELECT mv.employee_id, date_trunc('month', edge.moment AT TIME ZONE 'Asia/Taipei')::date
    FROM moves AS mv CROSS JOIN LATERAL (VALUES (lower(mv.span)), (upper(mv.span) - interval '1 microsecond')) AS edge(moment)
  ), figures AS (
    SELECT m.employee_id, m.month, hr.employee_month_minutes(m.employee_id, m.month, p_case) AS now,
      (SELECT round(coalesce(sum(mv.sign * extract(epoch FROM upper(cut.part) - lower(cut.part))), 0) / 60)
        FROM moves AS mv
        CROSS JOIN LATERAL (SELECT mv.span * tstzrange(m.month::timestamp AT TIME ZONE 'Asia/Taipei',
          (m.month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei') AS part) AS cut
        WHERE mv.employee_id = m.employee_id AND NOT isempty(cut.part))::integer AS change,
      (SELECT round(coalesce(sum(extract(epoch FROM upper(o.part) - lower(o.part))), 0) / 60)
        FROM c CROSS JOIN hr.employee_month_spans(m.employee_id, m.month) AS s(span)
        CROSS JOIN LATERAL (SELECT s.span * tstzrange(c.starts_at, c.ends_at) AS part) AS o
        WHERE m.employee_id = c.applicant AND c.starts_at IS NOT NULL AND NOT isempty(o.part))::integer AS leave
    FROM months AS m
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', f.employee_id, 'employee', e.name,
      'month', to_char(f.month, 'YYYY-MM'),
      'scheduledBefore', CASE WHEN c.status = 'approved' THEN n.work - f.change ELSE n.work END,
      'scheduledAfter', CASE WHEN c.status = 'approved' THEN n.work ELSE n.work + f.change END,
      'leaveBefore', n.leave, 'leaveAfter', n.leave + f.leave)
    ORDER BY f.employee_id <> c.applicant, f.employee_id, f.month), '[]'::jsonb)
  FROM figures AS f
  CROSS JOIN c
  JOIN hr.employee AS e ON e.employee_id = f.employee_id
  CROSS JOIN LATERAL (SELECT (f.now->>'workMinutes')::integer AS work, (f.now->>'leaveMinutes')::integer AS leave) AS n
$function$;

CREATE OR REPLACE FUNCTION hr.leave_request_card(p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object('kind', 'leave', 'caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no,
    'unit', d.name, 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at, 'minutes', l.minutes,
    'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id), 'submittedAt', a.submitted_at, 'closedAt', a.closed_at,
    'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.leave_request AS l ON l.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$function$;

CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('leave', jsonb_build_object(
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
    'minutes', l.minutes, 'shifts', l.shifts, 'reason', CASE WHEN NOT h.hidden THEN l.reason END,
    'lateReason', CASE WHEN NOT h.hidden THEN l.late_reason END,
    'annual', CASE WHEN NOT h.hidden THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'substitutes', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', s.work_date, 'employeeId', s.employee_id, 'name', c.name,
          'unit', cd.name, 'status', coalesce(st.status, 'waiting'),
          'change', jsonb_build_object('employeeId', s.employee_id, 'employee', c.name, 'date', s.work_date,
            'before', hr.roster_day_label(s.before_day), 'after', hr.roster_day_label(s.after_day)))
        ORDER BY s.work_date)
      FROM hr.leave_substitute AS s
      JOIN hr.employee AS c ON c.employee_id = s.employee_id
      LEFT JOIN hr.department AS cd ON cd.department_id = c.department_id
      LEFT JOIN hr.approval_case_step AS st
        ON st.case_id = s.case_id AND st.action = 'confirm' AND st.employee_id = s.employee_id
      WHERE s.case_id = l.case_id), '[]'::jsonb)),
    'hours', CASE WHEN h.managing THEN hr.case_month_hours(l.case_id) END)
  FROM hr.leave_request AS l
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, l.case_id) AS body) AS v
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = l.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) AS managing
  ) AS r
  CROSS JOIN LATERAL (
    SELECT r.managing,
      EXISTS (SELECT 1 FROM hr.leave_substitute AS s WHERE s.case_id = l.case_id AND s.employee_id = p_actor)
        AND l.employee_id <> p_actor AND NOT r.managing AS hidden
  ) AS h
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$function$;

CREATE OR REPLACE FUNCTION hr.shift_swap_plan(p_employee integer, p_date date, p_target integer, p_target_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  apart boolean := p_date IS DISTINCT FROM p_target_date;
  mine_x jsonb;
  mine_y jsonb;
  theirs_x jsonb;
  theirs_y jsonb;
  v_days jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF p_date < today OR p_target_date < today THEN
    problem := '調班日期不能早於今天。';
  ELSIF p_target = p_employee THEN
    problem := '不能和自己調班。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_target AND employment_status = 'active') THEN
    problem := '找不到可調班的在職同仁。';
  END IF;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', '[]'::jsonb, 'changes', '[]'::jsonb, 'problem', problem);
  END IF;

  mine_x := hr.roster_effective_day(p_employee, p_date);
  theirs_y := hr.roster_effective_day(p_target, p_target_date);
  mine_y := CASE WHEN apart THEN hr.roster_effective_day(p_employee, p_target_date) ELSE mine_x END;
  theirs_x := CASE WHEN apart THEN hr.roster_effective_day(p_target, p_date) ELSE theirs_y END;
  problem := CASE
    WHEN mine_x IS NULL OR mine_y IS NULL THEN '這天沒有已生效的班表。'
    WHEN theirs_y IS NULL OR theirs_x IS NULL THEN '對象這天沒有已生效的班表。'
    WHEN mine_x->>'kind' <> 'work' THEN '這天沒有上班，不能調出。'
    WHEN theirs_y->>'kind' <> 'work' THEN '對象這天沒有上班，不能換。'
    WHEN apart AND theirs_x->>'kind' = 'work' THEN '對象在你的調班日已有班，只能選同一天互換。'
    WHEN apart AND mine_y->>'kind' = 'work' THEN '你在對象的日期已有班，只能選同一天互換。'
  END;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', '[]'::jsonb, 'changes', '[]'::jsonb, 'problem', problem);
  END IF;

  v_days := CASE WHEN apart THEN jsonb_build_array(mine_x, theirs_x, mine_y, theirs_y)
    ELSE jsonb_build_array(mine_x, theirs_x) END;
  v_changes := hr.roster_swap_changes(v_days);
  -- The shifts given away must not be on leave or corrected, approved or still being approved.
  IF EXISTS (
    SELECT 1 FROM (VALUES (p_employee, p_date), (p_target, p_target_date)) AS g(person, day)
    WHERE EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = g.person AND a.status IN ('submitted', 'approved')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS s WHERE (s->>'date')::date = g.day)
    ) OR EXISTS (
      SELECT 1 FROM hr.punch_correction AS c JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE c.employee_id = g.person AND c.work_date = g.day AND a.status IN ('submitted', 'approved')
    )
  ) THEN
    problem := '這班已有請假或補打卡申請，不能調班。';
  ELSIF hr.roster_case_overlap(v_changes) THEN
    problem := '交換後會和前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('days', v_days, 'changes', v_changes, 'problem', problem);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer, p_starts timestamp with time zone DEFAULT NULL::timestamp with time zone, p_ends timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_date date := (p_shift->>'date')::date;
  mine jsonb;
  theirs jsonb;
  v_after jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF v_date < today THEN
    problem := '代班的班次不能早於今天。';
  ELSIF p_substitute = p_employee THEN
    problem := '不能指定自己為代班人。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_substitute AND employment_status = 'active') THEN
    problem := '找不到可代班的在職同仁。';
  ELSIF NOT EXISTS (
    SELECT 1 FROM hr.employee AS c JOIN hr.employee AS e ON e.department_id = c.department_id
    WHERE c.employee_id = p_substitute AND e.employee_id = p_employee
  ) THEN
    problem := '代班人要和你同單位。';
  ELSE
    theirs := hr.roster_effective_day(p_substitute, v_date);
    problem := CASE WHEN theirs IS NULL THEN '代班人這天沒有已生效的班表。'
      WHEN theirs->>'kind' = 'work' THEN '代班人這天已有班，不能代班。' END;
  END IF;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('changes', '[]'::jsonb, 'problem', problem);
  END IF;
  mine := hr.roster_effective_day(p_employee, v_date);
  v_after := mine;
  IF p_shift->>'whole' = 'false' AND p_starts IS NOT NULL AND p_ends IS NOT NULL THEN
    v_after := mine || jsonb_build_object('shiftTypeVersionId', NULL, 'segments', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'start', to_char(greatest(g.starts_at, p_starts) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
          'end', to_char(least(g.ends_at, p_ends) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'))
        ORDER BY g.starts_at)
      FROM (
        SELECT (x->>'start')::timestamptz AS starts_at, (x->>'end')::timestamptz AS ends_at
        FROM jsonb_array_elements(mine->'segments') AS x
      ) AS g
      WHERE g.starts_at < p_ends AND g.ends_at > p_starts), '[]'::jsonb));
  END IF;
  v_changes := jsonb_build_array(jsonb_build_object('employeeId', p_substitute, 'date', v_date, 'before', theirs,
    'after', v_after));
  IF hr.roster_case_overlap(v_changes) THEN
    problem := '代班後會和代班人前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('changes', v_changes, 'problem', problem);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.roster_draft_save(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 THEN
    RETURN hr.roster_approval_error(422,'請檢查日期、班別、備註及時段起訖。');
  END IF;

  -- Use the same lock order as approval dispatch and draft saves across adjacent months.
  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_member_can_write(p_viewer_id,p_unit_id,p_employee_id) THEN
    RETURN hr.roster_approval_error(403,'只能編輯自己或直屬單位成員的班表。');
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_member_submission AS s
    WHERE s.department_id=p_unit_id AND s.month_start=p_month AND s.employee_id=p_employee_id AND s.status='submitted'
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出，請重新載入。'); END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status IN ('submitted','effective')
      AND d.employee_id=p_employee_id
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出或生效，請重新載入。'); END IF;

  RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.roster_member_submit(p_actor integer, p_unit integer, p_employee integer, p_month date, p_revision integer, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  draft hr.roster_version%ROWTYPE;
  submission bigint;
  days jsonb;
  conflict date;
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 OR p_revision IS NULL OR p_revision<0
    OR p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN
    RETURN hr.roster_approval_error(422,'請檢查班表月份及版本。');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_member_can_write(p_actor,p_unit,p_employee) THEN
    RETURN hr.roster_approval_error(403,'只能送出自己或直屬單位成員的班表。');
  END IF;
  SELECT s.submission_id INTO submission FROM hr.roster_member_submission AS s
  WHERE s.department_id=p_unit AND s.month_start=p_month AND s.employee_id=p_employee AND s.status='submitted';
  IF FOUND THEN RETURN jsonb_build_object('submissionId',submission::text); END IF;

  PERFORM pg_advisory_xact_lock(8291,p_employee);
  SELECT v.* INTO draft FROM hr.roster_version AS v
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft' FOR UPDATE;
  IF NOT FOUND AND p_revision=0 AND NOT EXISTS (
    SELECT 1 FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status IN ('submitted','effective')
  ) THEN RETURN hr.roster_approval_error(422,'請先排定至少一筆班次或休假。'); END IF;
  IF draft.revision IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409,'班表已變更或送出，請重新載入。');
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
      AND (d.work_date<p_month OR d.work_date>=p_month+interval '1 month')
  ) THEN RETURN hr.roster_approval_error(422,'班表含有不適用的日期，請核對後重送。'); END IF;

  SELECT d.work_date INTO conflict
  FROM hr.roster_day AS d CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
  JOIN hr.roster_day AS other ON other.employee_id=d.employee_id AND other.work_date BETWEEN d.work_date-1 AND d.work_date+1
  JOIN hr.roster_version AS other_version ON other_version.version_id=other.version_id
  CROSS JOIN LATERAL hr.roster_day_segments(other) AS other_segment
  WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
    AND other_version.status IN ('draft','submitted','effective')
    AND (other.version_id<>draft.version_id OR (s.roster_day_id,s.segment_no)<(other_segment.roster_day_id,other_segment.segment_no))
    AND NOT (other_version.status='effective' AND other_version.department_id=p_unit AND other_version.month_start=p_month)
    AND hr.roster_paid_ranges(d.shift_code,d.work_date,s.starts_at,s.ends_at)
      && hr.roster_paid_ranges(other.shift_code,other.work_date,other_segment.starts_at,other_segment.ends_at)
  ORDER BY d.work_date LIMIT 1;
  IF FOUND THEN
    RETURN hr.roster_approval_error(422,'班次在 ' || to_char(conflict,'YYYY-MM-DD') || ' 發生重疊，請核對後重送。');
  END IF;

  days:=hr.roster_member_snapshot(draft.version_id,p_employee);
  IF days='[]'::jsonb THEN RETURN hr.roster_approval_error(422,'請先排定至少一筆班次或休假。'); END IF;

  INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,is_late,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),days)
  RETURNING submission_id INTO submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
  RETURN jsonb_build_object('submissionId',submission::text);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.roster_packet_members(p_unit integer, p_month date)
 RETURNS TABLE(employee_id integer, department_id integer, name text, submission_id bigint, version_id bigint, status text, reason text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT * FROM hr.roster_packet_members(p_unit,p_month,false)
$function$;

CREATE OR REPLACE FUNCTION hr.roster_packet_members(p_unit integer, p_month date, p_direct_only boolean)
 RETURNS TABLE(employee_id integer, department_id integer, name text, submission_id bigint, version_id bigint, status text, reason text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT e.employee_id,e.department_id,e.name::text,
    CASE WHEN m.status IN ('submitted','returned') THEN m.submission_id END,
    v.version_id,
    CASE WHEN v.status='effective' THEN 'effective'
         WHEN v.status='submitted' OR m.status='submitted' THEN 'submitted'
         WHEN m.status='returned' THEN 'returned' ELSE 'draft' END,
    (SELECT ev.reason FROM hr.roster_member_submission_event AS ev
      WHERE ev.submission_id=m.submission_id AND ev.action='return' ORDER BY ev.event_id DESC LIMIT 1)
  FROM hr.employee AS e JOIN hr.department AS d USING(department_id)
  LEFT JOIN LATERAL (
    SELECT s.submission_id,s.status FROM hr.roster_member_submission AS s
    WHERE s.department_id=e.department_id AND s.month_start=p_month AND s.employee_id=e.employee_id
    ORDER BY (s.status='submitted') DESC,s.submission_id DESC LIMIT 1
  ) AS m ON true
  LEFT JOIN LATERAL (
    SELECT rv.version_id,rv.status FROM hr.roster_version AS rv
    WHERE rv.department_id=e.department_id AND rv.month_start=p_month AND rv.status IN ('draft','submitted','effective')
      AND EXISTS(SELECT 1 FROM hr.roster_day AS day WHERE day.version_id=rv.version_id AND day.employee_id=e.employee_id)
    ORDER BY CASE rv.status WHEN 'effective' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END LIMIT 1
  ) AS v ON true
  WHERE d.is_active AND e.employment_status='active' AND CASE WHEN p_direct_only THEN e.department_id=p_unit ELSE hr.roster_packet_owner(e.department_id,0)=p_unit END
$function$;

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received FROM members
  ), batch AS (
    SELECT count(*) AS available,md5(string_agg(submission_id::text,',' ORDER BY submission_id)) AS batch_key
    FROM hr.roster_unit_batch(p_unit,p_month)
  ), latest_case AS (
    SELECT a.case_id,v.status FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.department_id=p_unit AND v.month_start=p_month
    ORDER BY (v.status='submitted') DESC,v.version_no DESC LIMIT 1
  ), route AS (
    SELECT owner.department_id, r.lower_steps, r.hospital_person,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,batch.*,route.hospital_person,
      route.department_id=1 AND jsonb_array_length(route.lower_steps)=0 AS hospital_sender,
      route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN latest_case.status='submitted' THEN '目前有一批簽核中，結案後可再送出。'
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN batch.available=0 AND NOT EXISTS(SELECT 1 FROM hr.roster_version
          WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN '目前沒有可送出的個人班表。'
      END AS reason
    FROM progress CROSS JOIN batch CROSS JOIN route LEFT JOIN latest_case ON true
  ), result AS (
    SELECT *,available>0 AND reason IS NULL AS can_submit
    FROM stage
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status='submitted' THEN status WHEN can_submit THEN 'ready'
      WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      WHEN EXISTS(SELECT 1 FROM hr.roster_version
        WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN 'effective'
      ELSE 'draft' END,
    'canSubmit',can_submit,'batchSize',available,'batchKey',CASE WHEN can_submit THEN batch_key END,
    'canApproveOnSubmit',can_submit AND coalesce(hospital_sender,false),
    'needsHospitalAction',coalesce(needs_choice,false),'reason',reason,
    'hospitalRecipient',CASE WHEN can_submit AND needs_choice THEN (
      SELECT jsonb_build_object('employee',e.name,'title',j.name)
      FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employee_id=hospital_person
    ) END)
  FROM result
$function$;

CREATE OR REPLACE FUNCTION hr.roster_member_states(p_actor integer, p_unit integer, p_month date, p_due_day integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH visibility AS (
    SELECT hr.has_system_admin_grant(p_actor) OR EXISTS (
      SELECT 1 FROM hr.roster_approval_path(p_unit) AS p
      JOIN hr.roster_approval_managers() AS m USING (department_id) WHERE m.employee_id=p_actor
    ) AS view_all
    WHERE hr.roster_approval_scope(p_actor,p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
      AND p_due_day BETWEEN 1 AND 31
  ), actions AS (
    SELECT m.*,v.status AS version_status,hr.roster_member_can_write(p_actor,p_unit,m.employee_id) AS can_write
    FROM visibility
    CROSS JOIN hr.roster_packet_members(p_unit,p_month,true) AS m
    LEFT JOIN hr.roster_version AS v USING(version_id)
    WHERE visibility.view_all OR m.employee_id=p_actor
  )
  SELECT coalesce(jsonb_object_agg(a.employee_id::text,jsonb_strip_nulls(jsonb_build_object(
    'status',a.status,
    'canEdit',a.can_write AND a.status IN ('draft','returned'),
    'canSubmit',a.can_write AND a.status IN ('draft','returned'),
    'canWithdraw',a.can_write AND a.status='submitted' AND a.version_status IS NOT DISTINCT FROM 'draft'
      AND a.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(a.submission_id),
    'submissionId',a.submission_id::text,
    'reason',CASE WHEN a.status='returned' THEN a.reason END
  ))),'{}'::jsonb) FROM actions AS a
$function$;

CREATE OR REPLACE FUNCTION hr.roster_unit_view(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH member AS (
    SELECT 1 FROM hr.employee AS e JOIN hr.department AS d USING (department_id)
    WHERE e.employee_id=p_actor AND e.department_id=p_unit AND e.employment_status='active' AND d.is_active
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), people AS (
    SELECT e.employee_id, e.employee_no, e.name, t.name AS job_title
    FROM member CROSS JOIN hr.employee AS e LEFT JOIN hr.job_title AS t USING (job_title_id)
    WHERE e.department_id=p_unit AND e.employment_status='active'
  )
  SELECT jsonb_build_object(
    'people', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'name', p.name,
      'jobTitle', p.job_title) ORDER BY p.employee_no) FROM people AS p), '[]'::jsonb),
    'days', coalesce((SELECT jsonb_agg(day - 'note' ORDER BY day->>'date', (day->>'employeeId')::integer)
      FROM hr.roster_workspace_draft(p_unit, p_month,
        (SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id)) FROM people AS p)) AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.days) AS day), '[]'::jsonb))
  FROM member
$function$;

CREATE OR REPLACE FUNCTION hr.roster_review_month(p_actor integer, p_unit integer, p_month date, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  selected record;
  stage jsonb;
  members jsonb;
  days jsonb;
  source_case bigint;
  case_status text;
  legacy_version bigint;
  unit_case boolean:=false;
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN stage:=hr.roster_unit_stage(p_actor,p_unit,p_month); END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id,NULL::bigint AS case_id INTO selected
    FROM hr.department AS d JOIN hr.roster_review_case_units(p_case) AS u ON u.unit_id=d.department_id
    JOIN hr.roster_approval_case AS a ON a.case_id=p_case JOIN hr.roster_version AS v USING(version_id)
    WHERE d.department_id=p_unit AND v.month_start=p_month AND hr.roster_review_case_access(p_actor,p_case);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆案件的單位班表。'); END IF;
    source_case:=p_case;
  END IF;

  IF source_case IS NOT NULL THEN
    SELECT v.status,CASE WHEN a.workflow_mode='legacy' THEN v.version_id END,a.workflow_mode='unit'
    INTO case_status,legacy_version,unit_case
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=source_case;
  END IF;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,m.submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(m.version_id,e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(r.submission_id)
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.home_attention_counts(p_personal integer, p_own integer, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  last_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '1 month')::date;
  next_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') + interval '1 month')::date;
  returned_since timestamptz := statement_timestamp() - interval '30 days';
  went_live constant timestamptz := TIMESTAMPTZ '2026-12-18 12:00:00+08';
  result jsonb := '{}'::jsonb;
BEGIN
  IF p_personal IS NOT NULL THEN
    result := result || jsonb_strip_nulls(jsonb_build_object(
      'corrections', (
        SELECT count(DISTINCT d.work_date) FROM (
          SELECT s.work_date
          FROM hr.employee AS e
          CROSS JOIN LATERAL hr.punch_correction_state(e.employee_id, last_month, next_month - 1) AS s
          WHERE e.employee_id = p_personal AND e.attendance_required
            AND EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = e.employee_id)
            AND EXISTS (SELECT 1 FROM unnest(s.apply) AS a(endpoint) WHERE s.day->'shift'->a.endpoint->>'state' = 'missing')
          UNION ALL
          SELECT c.work_date
          FROM hr.punch_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_personal AND c.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.punch_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.employee_id = c.employee_id AND l.work_date = c.work_date AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
        ) AS d),
      'leave', (
        SELECT count(DISTINCT a.case_id)
        FROM hr.approval_case_step AS s
        JOIN hr.approval_case AS a ON a.case_id = s.case_id
        WHERE s.employee_id = p_personal AND s.action = 'confirm' AND s.status = 'waiting' AND a.status = 'submitted'
      ) + (
        SELECT count(*)
        FROM hr.approval_case AS a
        LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
        LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
        WHERE a.employee_id = p_personal AND a.case_type IN ('leave', 'shift_swap')
          AND a.status = 'returned' AND a.closed_at >= returned_since
          AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
          AND CASE a.case_type
            WHEN 'leave' THEN coalesce(
              (SELECT min((x->>'date')::date) FROM jsonb_array_elements(l.shifts) AS x),
              (l.starts_at AT TIME ZONE 'Asia/Taipei')::date) >= today - 7
            ELSE w.work_date >= today END),
      'roster', CASE WHEN p_due_day BETWEEN 1 AND 31 THEN (
        SELECT count(*)
        FROM hr.employee AS e
        CROSS JOIN (VALUES (this_month), (next_month)) AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members(e.department_id, p.month_start, true) AS m
        WHERE e.employee_id = p_personal AND m.employee_id = e.employee_id
          AND (m.status = 'returned' OR (p.month_start = next_month AND m.status = 'draft'
            AND statement_timestamp() >= hr.roster_approval_due(next_month, p_due_day) - interval '7 days'))
      ) END));
  END IF;

  IF p_own IS NOT NULL THEN
    result := result || jsonb_build_object(
      'profile', (
        SELECT count(*) FROM (
          SELECT DISTINCT ON (c.section) a.status, a.closed_at
          FROM hr.profile_change AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_own
          ORDER BY c.section, a.case_id DESC
        ) AS latest
        WHERE latest.status = 'returned' AND latest.closed_at >= returned_since),
      'calendar', (
        SELECT count(*) FROM hr.calendar_entry AS c
        WHERE c.deleted_at IS NULL AND c.updated_by_employee_id IS DISTINCT FROM p_own
          AND c.updated_at > coalesce((
            SELECT s.seen_at FROM hr.home_feature_seen AS s WHERE s.employee_id = p_own AND s.feature = 'calendar'
          ), went_live)));
    IF hr.has_system_admin_grant(p_own) THEN
      result := result || jsonb_build_object(
        'admin/punch-roster', (
          SELECT count(*) FROM jsonb_array_elements(hr.punch_roster_findings()->'findings') AS f
          WHERE f->>'level' = 'action'),
        'admin/email-log', (
          SELECT count(*) FROM hr.email_message AS m
          WHERE m.status = 'failed' AND m.created_at >= today::timestamp AT TIME ZONE 'Asia/Taipei'
        ) + (
          SELECT count(*) FROM (
            SELECT r.failure FROM hr.email_run AS r WHERE r.finished_at IS NOT NULL ORDER BY r.run_id DESC LIMIT 1
          ) AS latest
          WHERE latest.failure IS NOT NULL));
    END IF;
  END IF;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION hr.leave_request_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  first_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '12 months')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  kinds constant text[] := ARRAY['annual', 'sick', 'personal', 'official', 'funeral', 'marriage', 'prenatal', 'injury',
    'maternity', 'parental'];
  last_month date;
  v_month date;
  v_date date;
  v_starts timestamptz;
  v_ends timestamptz;
  v_quote jsonb;
  v_minutes integer;
  v_note text;
  v_late text;
  v_previous bigint;
  v_case bigint;
  v_body jsonb;
  v_annual jsonb;
  v_route record;
  v_day record;
  v_plan jsonb;
  v_problem text;
  v_type text;
  v_covers jsonb;
  v_items jsonb := '[]';
  v_item jsonb;
  v_changes jsonb := '[]';
  v_problems jsonb := '[]';
  v_some jsonb;
  v_person integer;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit', 'swapConfirm', 'swapDecline') THEN
    RETURN hr.shift_swap_request(p_actor, p_request, p_switch);
  END IF;

  IF operation = 'leaves' THEN
    IF coalesce(p_request->>'month', '') !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422, '請檢查請假月份。');
    END IF;
    v_month := (p_request->>'month' || '-01')::date;
    SELECT greatest(this_month, max(v.month_start)) INTO last_month
    FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE v.status = 'effective' AND d.employee_id = p_actor;
    IF v_month < first_month OR v_month > last_month THEN
      RETURN hr.roster_approval_error(422, '請假紀錄只能查看近一年與已生效班表的月份。');
    END IF;
    IF p_request->>'date' IS NOT NULL THEN
      IF p_request->>'date' !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN hr.roster_approval_error(422, '請檢查請假日期。');
      END IF;
      v_date := (p_request->>'date')::date;
      -- The shift the 請假/調班 button of 我的打卡紀錄 opens with, or why that day cannot take leave.
      SELECT d.day_kind, g.starts_at, g.ends_at INTO v_day
      FROM hr.roster_day AS d
      JOIN hr.roster_version AS v ON v.version_id = d.version_id
      CROSS JOIN LATERAL (
        SELECT min(s.starts_at) AS starts_at, max(s.ends_at) AS ends_at FROM hr.roster_day_segments(d) AS s
      ) AS g
      WHERE d.employee_id = p_actor AND v.status = 'effective' AND d.work_date = v_date
      ORDER BY v.effective_at DESC, v.version_id DESC LIMIT 1;
      v_body := CASE
        WHEN NOT FOUND THEN jsonb_build_object('date', v_date, 'problem', '這天沒有已生效的班表。')
        WHEN v_day.day_kind <> 'work' OR v_day.starts_at IS NULL
          THEN jsonb_build_object('date', v_date, 'problem', '這天是休假，不需請假。')
        WHEN v_date < today - 7 THEN jsonb_build_object('date', v_date, 'problem', '只能補申請 7 天內的請假。')
        ELSE jsonb_build_object('date', v_date, 'start', v_day.starts_at, 'end', v_day.ends_at)
      END;
    END IF;
    v_starts := v_month::timestamp AT TIME ZONE 'Asia/Taipei';
    v_ends := (v_month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei';
    RETURN jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'today', today,
      'firstMonth', to_char(first_month, 'YYYY-MM'), 'lastMonth', to_char(last_month, 'YYYY-MM'),
      'annual', hr.annual_leave_balance(p_actor),
      'monthMinutes', (
        SELECT coalesce(sum(l.minutes), 0) FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_actor AND a.status = 'approved' AND l.starts_at >= v_starts AND l.starts_at < v_ends),
      -- Leave starting in the month and swaps with either date in it; the assignee is whoever the case waits for:
      -- every colleague who still has to agree while any does, then the manager on the current step.
      'applications', coalesce((
        SELECT jsonb_agg(x.item || jsonb_build_object('caseId', x.case_id::text, 'status', x.status,
          'submittedAt', x.submitted_at, 'blockReason', x.block_reason,
          'assignee', (
            SELECT string_agg(n.name, '、' ORDER BY s.position)
            FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action IN ('approve', 'confirm')
              AND s.status = 'waiting' AND NOT EXISTS (
                SELECT 1 FROM hr.approval_case_step AS e
                WHERE e.case_id = s.case_id AND e.action IN ('approve', 'confirm') AND e.status = 'waiting'
                  AND e.position < s.position AND NOT (e.action = 'confirm' AND s.action = 'confirm'))),
          'confirming', EXISTS (SELECT 1 FROM hr.approval_case_step AS s
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action = 'confirm' AND s.status = 'waiting'),
          'declined', EXISTS (SELECT 1 FROM hr.approval_case_event AS ev
            WHERE ev.case_id = x.case_id AND ev.action = 'decline'))
          ORDER BY x.sort_at DESC, x.case_id DESC)
        FROM (
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, l.starts_at AS sort_at,
            jsonb_build_object('kind', 'leave', 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
              'minutes', l.minutes, 'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id)) AS item
          FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND l.starts_at >= v_starts AND l.starts_at < v_ends
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason,
            least(w.work_date, w.target_date)::timestamp AT TIME ZONE 'Asia/Taipei',
            jsonb_build_object('kind', 'swap', 'date', w.work_date, 'targetDate', w.target_date, 'target', t.name)
          FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
          JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
          WHERE w.employee_id = p_actor AND (w.work_date >= v_month AND w.work_date < v_month + interval '1 month'
            OR w.target_date >= v_month AND w.target_date < v_month + interval '1 month')
        ) AS x
      ), '[]'::jsonb),
      -- 調班 and 代班 waiting for this employee to agree; a 代班人 is not told the type or the reason of the leave, and
      -- sees only the shifts they would take.
      'confirmations', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text,
          'kind', CASE a.case_type WHEN 'shift_swap' THEN 'swap' ELSE 'substitute' END,
          'applicant', jsonb_build_object('name', e.name, 'unit', d.name), 'submittedAt', a.submitted_at,
          'reason', w.reason, 'changes', hr.roster_change_labels(CASE WHEN a.case_type = 'leave' THEN (
            SELECT jsonb_agg(c ORDER BY c->>'date') FROM jsonb_array_elements(hr.roster_case_changes(a.case_id)) AS c
            WHERE (c->>'employeeId')::integer = p_actor) ELSE hr.roster_case_changes(a.case_id) END))
          ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case_step AS s
        JOIN hr.approval_case AS a ON a.case_id = s.case_id
        JOIN hr.employee AS e ON e.employee_id = a.employee_id
        JOIN hr.department AS d ON d.department_id = a.department_id
        LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
        WHERE s.employee_id = p_actor AND s.action = 'confirm' AND s.status = 'waiting' AND a.status = 'submitted'
      ), '[]'::jsonb),
      -- The days from today to the end of next month this employee works, for the 調班 form's first field.
      'workDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day)) ORDER BY g.day)
        FROM generate_series(today::timestamp, date_trunc('month', today) + interval '2 months' - interval '1 day',
          interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'work'
      ), '[]'::jsonb),
      -- The days a leave can start or end on: the effective work days from the later of the month's first day and seven
      -- days ago to the end of the last month with an effective roster, with the times of each part of the shift.
      'leaveDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day),
          'segments', m.day->'segments') ORDER BY g.day)
        FROM generate_series(greatest(v_month, today - 7)::timestamp,
          last_month + interval '1 month' - interval '1 day', interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'work' AND jsonb_array_length(m.day->'segments') > 0
      ), '[]'::jsonb))
      || CASE WHEN v_body IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('prefill', v_body) END;
  END IF;

  IF operation = 'leaveRoute' THEN
    SELECT * INTO v_route FROM hr.approval_personal_route(p_actor, 'leave');
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '尚未設定所屬單位，無法送出簽核。'); END IF;
    RETURN jsonb_build_object('blockReason', v_route.reason, 'steps', (
      SELECT jsonb_agg(jsonb_build_object('position', s.position, 'employee', n.name, 'title', j.name,
        'action', s.action, 'status', 'waiting', 'departmentIds', to_jsonb(s.ids),
        'units', (SELECT jsonb_agg(d.name ORDER BY u.ordinality) FROM unnest(s.ids) WITH ORDINALITY AS u(id, ordinality)
          JOIN hr.department AS d ON d.department_id = u.id)) ORDER BY s.position)
      FROM (
        SELECT l.ordinality::integer AS position, (l.step->>'employee_id')::integer AS person,
          ARRAY(SELECT x::integer FROM jsonb_array_elements_text(l.step->'department_ids') AS x) AS ids,
          'approve' AS action
        FROM jsonb_array_elements(v_route.lower_steps) WITH ORDINALITY AS l(step, ordinality)
        UNION ALL
        SELECT jsonb_array_length(v_route.lower_steps) + 1, v_route.hospital_person, ARRAY[1], v_route.hospital_action
      ) AS s
      LEFT JOIN hr.employee AS n ON n.employee_id = s.person
      LEFT JOIN hr.job_title AS j ON j.job_title_id = n.job_title_id
    ));
  END IF;

  IF operation IN ('leaveQuote', 'leaveSubmit') THEN
    -- The page before 逐班代班人 named one 代班人 for the whole leave; sent now it would be lost, so it is refused.
    IF p_request ? 'substituteId' THEN
      RETURN hr.roster_approval_error(409, '頁面已更新，請重新整理後再試。');
    END IF;
    IF operation = 'leaveSubmit' AND (p_request->>'type' IS NULL OR NOT p_request->>'type' = ANY(kinds)) THEN
      RETURN hr.roster_approval_error(422, '請選擇假別。');
    END IF;
    IF coalesce(p_request->>'startsAt', '') !~ stamp OR coalesce(p_request->>'endsAt', '') !~ stamp THEN
      RETURN hr.roster_approval_error(422, '請以半小時為單位選擇時間。');
    END IF;
    v_starts := (p_request->>'startsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    v_ends := (p_request->>'endsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    -- Rosters are published a month ahead, so a year of leave always reaches days without one; stopping here keeps a
    -- mistyped year from walking every day in between.
    IF greatest(v_starts, v_ends) - least(v_starts, v_ends) > interval '366 days' THEN
      RETURN hr.roster_approval_error(422, '請假期間有尚未生效的班表。');
    END IF;
    v_quote := hr.leave_quote(p_actor, least(v_starts, v_ends), greatest(v_starts, v_ends));
    -- Each end sits on the half-hour grid, or on the start or end of a shift the leave meets.
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[v_starts, v_ends]) AS t(moment)
      WHERE extract(minute FROM t.moment AT TIME ZONE 'Asia/Taipei') NOT IN (0, 30) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
        WHERE t.moment IN ((s->>'start')::timestamptz, (s->>'end')::timestamptz))
    ) THEN
      RETURN hr.roster_approval_error(422, '請以半小時為單位選擇時間。');
    END IF;
    IF v_ends <= v_starts THEN RETURN hr.roster_approval_error(422, '結束時間要晚於開始時間。'); END IF;
    -- 代班人 cover shifts one at a time: substitutes lists the date of each shift and the colleague asked to cover it.
    IF p_request ? 'substitutes' THEN
      IF jsonb_typeof(p_request->'substitutes') IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_request->'substitutes') > 62
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_request->'substitutes') AS c
          WHERE jsonb_typeof(c) IS DISTINCT FROM 'object' OR coalesce(c->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$'
            OR coalesce(c->>'employeeId', '') !~ '^\d{1,9}$')
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_request->'substitutes') AS c GROUP BY c->>'date' HAVING count(*) > 1) THEN
        RETURN hr.roster_approval_error(422, '請檢查代班人。');
      END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('date', (c->>'date')::date, 'employeeId', (c->>'employeeId')::integer,
          'shift', (SELECT s FROM jsonb_array_elements(v_quote->'shifts') AS s WHERE s->>'date' = c->>'date'))
          ORDER BY c->>'date'), '[]'::jsonb)
      INTO v_covers
      FROM jsonb_array_elements(p_request->'substitutes') AS c;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_covers) AS c WHERE c->>'shift' IS NULL) THEN
        RETURN hr.roster_approval_error(422, '代班的日期要是這次請假的班次。');
      END IF;
    END IF;

    IF operation = 'leaveSubmit' THEN
      IF jsonb_array_length(v_quote->'missingDates') > 0 THEN
        RETURN hr.roster_approval_error(422, '請假期間有尚未生效的班表。');
      END IF;
      IF (v_starts AT TIME ZONE 'Asia/Taipei')::date < today - 7 THEN
        RETURN hr.roster_approval_error(422, '只能補申請 7 天內的請假。');
      END IF;
      v_minutes := (v_quote->>'minutes')::integer;
      IF v_minutes = 0 THEN RETURN hr.roster_approval_error(422, '這段時間沒有需要請假的上班時段。'); END IF;
      IF v_minutes < 30 THEN RETURN hr.roster_approval_error(422, '請假時數至少 0.5 小時。'); END IF;
      v_note := nullif(btrim(p_request->>'reason', blank), '');
      IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '請假說明最多 200 字。'); END IF;
      -- Leave that has already begun is a late request and says why; otherwise no late reason is kept.
      IF v_starts < statement_timestamp() THEN
        v_late := btrim(p_request->>'lateReason', blank);
        IF coalesce(char_length(v_late), 0) NOT BETWEEN 1 AND 200 THEN
          RETURN hr.roster_approval_error(422, '請填寫補申請原因，最多 200 字。');
        END IF;
      END IF;
      IF p_request->>'previousCaseId' IS NOT NULL THEN
        IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
          RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
        END IF;
        v_previous := (p_request->>'previousCaseId')::bigint;
      END IF;
      -- One employee's leave and 補打卡 are sent one at a time (the same lock as 補打卡), so overlapping leave or a
      -- whole-shift leave beside a correction cannot slip in together. Every 代班人 is locked too, everyone in id
      -- order as 調班 does, so two requests for the same colleague on the same day cannot both pass.
      FOR v_person IN
        SELECT DISTINCT p.id FROM unnest(ARRAY[p_actor] || ARRAY(
          SELECT (c->>'employeeId')::integer FROM jsonb_array_elements(coalesce(v_covers, '[]'::jsonb)) AS c)) AS p(id)
        ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(7101, v_person);
      END LOOP;
    END IF;

    -- Each shift a 代班人 is asked to cover and the change it makes; then each colleague's shifts together, since
    -- covering neighbouring days must not overlap either.
    FOR v_item IN SELECT c FROM jsonb_array_elements(coalesce(v_covers, '[]'::jsonb)) AS c LOOP
      v_plan := hr.substitute_plan(p_actor, v_item->'shift', (v_item->>'employeeId')::integer, v_starts, v_ends);
      v_problem := v_plan->>'problem';
      IF v_problem IS NULL AND hr.roster_case_busy(ARRAY[(v_item->>'employeeId')::integer],
        ARRAY[(v_item->>'date')::date], NULL) THEN
        v_problem := '代班人這天已有處理中的調班或代班。';
      END IF;
      v_items := v_items || jsonb_build_array(jsonb_build_object('date', v_item->'date',
        'employeeId', v_item->'employeeId', 'change', v_plan->'changes'->0, 'problem', v_problem));
    END LOOP;
    FOR v_person IN SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(v_items) AS c LOOP
      SELECT jsonb_agg(c->'change') INTO v_some FROM jsonb_array_elements(v_items) AS c
      WHERE (c->>'employeeId')::integer = v_person AND c->>'problem' IS NULL;
      IF jsonb_array_length(v_some) > 1 AND hr.roster_case_overlap(v_some) THEN
        SELECT jsonb_agg(CASE WHEN (c->>'employeeId')::integer = v_person AND c->>'problem' IS NULL
            THEN c || jsonb_build_object('problem', '代班人接下這幾天的班後會重疊。') ELSE c END ORDER BY c->>'date')
        INTO v_items FROM jsonb_array_elements(v_items) AS c;
      END IF;
    END LOOP;
    SELECT coalesce(jsonb_agg(c->'change' ORDER BY c->>'date') FILTER (WHERE c->>'change' IS NOT NULL), '[]'::jsonb),
      coalesce(jsonb_agg(jsonb_build_object('date', c->'date', 'problem', c->'problem') ORDER BY c->>'date')
        FILTER (WHERE c->>'problem' IS NOT NULL), '[]'::jsonb)
    INTO v_changes, v_problems
    FROM jsonb_array_elements(v_items) AS c;

    IF operation = 'leaveQuote' THEN
      -- Each shift from today on lists the colleagues of the applicant's unit who could cover it on its own: active,
      -- off that day on an effective roster, in no other 調班 or 代班 that day, and not overlapping their own days.
      RETURN jsonb_set(v_quote, '{shifts}', coalesce((
        SELECT jsonb_agg(CASE WHEN (s->>'date')::date < today THEN s ELSE s || jsonb_build_object('candidates', coalesce((
            SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
              ORDER BY e.employee_no)
            FROM hr.employee AS me
            JOIN hr.employee AS e ON e.department_id = me.department_id
            LEFT JOIN hr.department AS d ON d.department_id = e.department_id
            CROSS JOIN LATERAL (SELECT hr.roster_effective_day(e.employee_id, (s->>'date')::date) AS day) AS r
            WHERE me.employee_id = p_actor AND e.employee_id <> p_actor AND e.employment_status = 'active'
              AND CASE WHEN r.day->>'kind' = 'off'
                THEN NOT hr.roster_case_busy(ARRAY[e.employee_id], ARRAY[(s->>'date')::date], NULL)
                  AND hr.substitute_plan(p_actor, s, e.employee_id, v_starts, v_ends)->>'problem' IS NULL
                ELSE false END), '[]'::jsonb)) END ORDER BY x.ordinality)
        FROM jsonb_array_elements(v_quote->'shifts') WITH ORDINALITY AS x(s, ordinality)), '[]'::jsonb))
        || jsonb_build_object('late', v_starts < statement_timestamp(), 'substitutes', CASE WHEN v_covers IS NOT NULL
          THEN jsonb_build_object('changes', hr.roster_change_labels(v_changes), 'problems', v_problems) END);
    END IF;

    IF EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = p_actor AND a.status IN ('submitted', 'approved')
        AND tstzrange(l.starts_at, l.ends_at) && tstzrange(v_starts, v_ends)
    ) THEN
      RETURN hr.roster_approval_error(409, '這段時間已有請假申請。');
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
      JOIN hr.punch_correction AS c ON c.employee_id = p_actor AND c.work_date = (s->>'date')::date
      JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE (s->>'whole')::boolean AND a.status IN ('submitted', 'approved')
    ) THEN
      RETURN hr.roster_approval_error(422, '這班已申請補打卡，不能整班請假。');
    END IF;
    IF p_request->>'type' = 'annual' THEN
      v_annual := hr.annual_leave_balance(p_actor);
      IF NOT (v_annual->>'set')::boolean THEN
        RETURN hr.roster_approval_error(422, '尚未設定特休起始餘額，請洽人事。');
      END IF;
      IF (v_annual->>'availableMinutes')::integer < v_minutes THEN
        RETURN hr.roster_approval_error(422, '特休餘額不足。');
      END IF;
    END IF;
    IF hr.roster_case_busy(ARRAY[p_actor],
      ARRAY(SELECT (s->>'date')::date FROM jsonb_array_elements(v_quote->'shifts') AS s), NULL) THEN
      RETURN hr.roster_approval_error(409, '這班已有處理中的調班或代班申請。');
    END IF;
    SELECT c INTO v_item FROM jsonb_array_elements(v_items) AS c WHERE c->>'problem' IS NOT NULL
    ORDER BY c->>'date' LIMIT 1;
    IF FOUND THEN
      RETURN hr.roster_approval_error(
        CASE WHEN v_item->>'problem' = '代班人這天已有處理中的調班或代班。' THEN 409 ELSE 422 END,
        to_char((v_item->>'date')::date, 'FMMM') || ' 月 ' || to_char((v_item->>'date')::date, 'FMDD') || ' 日：'
          || (v_item->>'problem'));
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'leave' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;

    -- Each 代班人 confirms once, in the order of the first shift they cover, before any manager.
    BEGIN
      v_case := hr.approval_case_open(p_actor, 'leave', v_previous, p_switch,
        ARRAY(SELECT (c->>'employeeId')::integer FROM jsonb_array_elements(v_items) AS c ORDER BY c->>'date'));
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason,
      late_reason)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late);
    INSERT INTO hr.leave_substitute(case_id, work_date, employee_id, before_day, after_day)
    SELECT v_case, (c->>'date')::date, (c->>'employeeId')::integer, c->'change'->'before', c->'change'->'after'
    FROM jsonb_array_elements(v_items) AS c;
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('leaveWithdraw', 'leaveCase') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查請假申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'leaveWithdraw' THEN
      IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type IN ('leave', 'shift_swap')) THEN
        RETURN hr.roster_approval_error(404, '找不到這件請假申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    v_body := CASE WHEN v_type = 'shift_swap' THEN hr.shift_swap_detail(p_actor, v_case)
      ELSE hr.leave_request_detail(p_actor, v_case) END;
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件請假申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查請假操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '請假資料格式有誤。');
END;
$function$;

DROP FUNCTION hr.long_leaves(integer[], date, date, boolean);
DROP FUNCTION hr.leave_day_quote(integer, date, date);
DROP FUNCTION hr.employee_month_shifts(integer, date);
DROP FUNCTION hr.leave_taken(hr.leave_request, date);

ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_by_day_check;
ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_minutes_check;
ALTER TABLE hr.leave_request ADD CONSTRAINT leave_request_minutes_check CHECK (minutes > 0);
ALTER TABLE hr.leave_request DROP COLUMN by_day;

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261222140000_add_long_leave';
