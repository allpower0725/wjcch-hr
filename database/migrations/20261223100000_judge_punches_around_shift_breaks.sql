SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Two parts of a shift 3 hours or more apart are each punched in and out, so the clock-out before the break and the
-- clock-in after it are judged, corrected and counted as the two ends of the shift are.
-- * New function hr.shift_breaks finds those breaks and holds the first work date they are judged on.
-- * New table hr.punch_correction_break keeps the times a 補打卡 asks for around a break. A case may ask for nothing
--   else, so hr.punch_correction no longer requires a time of its own; hr.punch_correction_request does.
-- * Six functions change with their signatures and grants as they were. A shift without such a break gives what it gave.
-- No row is written.

-- The breaks of 3 hours or more in a shift, numbered from 1; parts closer together count as one. Judged for work dates
-- from the day this was introduced, so rosters worked before it keep their results.
CREATE FUNCTION hr.shift_breaks(p_worked tstzmultirange, p_date date)
RETURNS TABLE(break_no integer, starts_at timestamptz, ends_at timestamptz)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT row_number() OVER (ORDER BY g.starts_at)::integer, g.starts_at, g.ends_at
  FROM (
    SELECT upper(r) AS starts_at, lead(lower(r)) OVER (ORDER BY lower(r)) AS ends_at FROM unnest(p_worked) AS r
  ) AS g
  WHERE p_date >= DATE '2026-12-22' AND g.ends_at - g.starts_at >= interval '3 hours'
$function$;

CREATE TABLE hr.punch_correction_break (
  case_id bigint NOT NULL REFERENCES hr.punch_correction(case_id),
  -- Which break of the shift, from 1, and its times when the case was sent.
  break_no smallint NOT NULL CHECK (break_no BETWEEN 1 AND 9),
  break_start timestamptz NOT NULL,
  break_end timestamptz NOT NULL,
  -- The clock-out before the break and the clock-in after it.
  out_at timestamptz,
  in_at timestamptz,
  PRIMARY KEY (case_id, break_no),
  CHECK (break_end > break_start),
  CHECK (out_at IS NOT NULL OR in_at IS NOT NULL),
  CHECK (out_at <= break_end),
  CHECK (in_at >= break_start),
  CHECK (out_at < in_at),
  CHECK (date_trunc('minute', out_at) = out_at AND date_trunc('minute', in_at) = in_at)
);
ALTER TABLE hr.punch_correction_break ENABLE ROW LEVEL SECURITY;

ALTER TABLE hr.punch_correction DROP CONSTRAINT punch_correction_check1;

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
  ), fix_break AS (
    -- The same for the ends around a break inside a shift, found by the break's times.
    SELECT c.work_date, k.break_start, k.break_end,
      (array_agg(k.out_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND k.out_at IS NOT NULL))[1]
        AS out_at,
      (array_agg(k.in_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND k.in_at IS NOT NULL))[1] AS in_at,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND k.out_at IS NOT NULL))[1]
        AS out_case,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND k.in_at IS NOT NULL))[1]
        AS in_case
    FROM hr.punch_correction_break AS k
    JOIN hr.punch_correction AS c ON c.case_id = k.case_id
    JOIN hr.approval_case AS a ON a.case_id = c.case_id
    CROSS JOIN person AS p
    WHERE c.employee_id = p_employee AND c.work_date BETWEEN p.first_day AND p.last_day
      AND a.status IN ('submitted', 'approved')
    GROUP BY c.work_date, k.break_start, k.break_end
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
    -- 長假 takes the whole shift of each of its work dates, past midnight too.
    SELECT s.roster_day_id,
      s.worked * coalesce(range_agg(hr.leave_taken(l, s.work_date)) FILTER (WHERE a.status = 'approved'),
        '{}'::tstzmultirange) AS approved,
      s.worked - coalesce(range_agg(hr.leave_taken(l, s.work_date)) FILTER (WHERE a.status = 'approved'),
        '{}'::tstzmultirange) AS remaining,
      s.worked - coalesce(range_agg(hr.leave_taken(l, s.work_date)), '{}'::tstzmultirange) AS unasked,
      array_agg(DISTINCT l.leave_type ORDER BY l.leave_type) FILTER (WHERE a.status = 'approved') AS types,
      array_agg(a.case_id::text ORDER BY a.case_id) FILTER (WHERE a.status = 'submitted') AS pending
    FROM shift AS s
    JOIN hr.leave_request AS l ON l.employee_id = p_employee
      AND s.worked && tstzmultirange(hr.leave_taken(l, s.work_date))
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    GROUP BY s.roster_day_id, s.worked
  ), rest AS (
    SELECT s.roster_day_id, k.break_no, k.starts_at, k.ends_at
    FROM shift AS s
    CROSS JOIN LATERAL hr.shift_breaks(s.worked, s.work_date) AS k
    WHERE s.starts_at IS NOT NULL
  ), block AS (
    -- The parts of a shift that are punched on their own: the whole shift, or what lies around each of its breaks.
    SELECT s.roster_day_id, s.work_date, s.starts_at AS shift_start, s.ends_at AS shift_end, n.block_no,
      coalesce(b.ends_at, s.starts_at) AS starts_at, coalesce(a.starts_at, s.ends_at) AS ends_at,
      b.starts_at AS break_start, a.ends_at AS break_end
    FROM shift AS s
    CROSS JOIN person AS p
    CROSS JOIN LATERAL generate_series(0, (SELECT count(*)::integer FROM rest AS r
      WHERE r.roster_day_id = s.roster_day_id)) AS n(block_no)
    LEFT JOIN rest AS b ON b.roster_day_id = s.roster_day_id AND b.break_no = n.block_no
    LEFT JOIN rest AS a ON a.roster_day_id = s.roster_day_id AND a.break_no = n.block_no + 1
    WHERE s.starts_at IS NOT NULL AND p.attendance_required
  ), timed AS (
    SELECT k.*, CASE WHEN b.roster_day_id IS NOT NULL
        THEN b.remaining * tstzmultirange(tstzrange(k.starts_at, k.ends_at)) END AS remaining,
      lag(k.ends_at) OVER w AS previous_end, lead(k.starts_at) OVER w AS next_start
    FROM block AS k
    LEFT JOIN absence AS b ON b.roster_day_id = k.roster_day_id
    WINDOW w AS (ORDER BY k.starts_at)
  ), bounds AS (
    -- Partial approved leave judges a part by the time left; leave throughout leaves nothing to judge.
    SELECT t.*, coalesce(lower(t.remaining), t.starts_at) AS from_at, coalesce(upper(t.remaining), t.ends_at) AS to_at,
      coalesce(t.remaining = '{}'::tstzmultirange, false) AS on_leave
    FROM timed AS t
  ), window_ AS (
    SELECT t.roster_day_id, t.work_date, t.shift_start, t.shift_end, t.block_no, t.starts_at AS block_start,
      t.ends_at AS block_end, t.break_start, t.break_end, t.from_at AS starts_at, t.to_at AS ends_at, t.on_leave,
      -- The first and the last part left to work hold the clock-in and the clock-out of the shift.
      t.block_no = min(t.block_no) FILTER (WHERE NOT t.on_leave) OVER d AS is_first,
      t.block_no = max(t.block_no) FILTER (WHERE NOT t.on_leave) OVER d AS is_last,
      -- Inside a shift a punch goes to the nearer part. Where the windows of neighbouring shifts overlap, a punch in the
      -- overlap goes to the nearer shift.
      CASE WHEN t.break_start IS NOT NULL THEN t.break_start + (t.starts_at - t.break_start) / 2
        WHEN t.previous_end IS NULL THEN t.starts_at - interval '2 hours'
        ELSE greatest(t.starts_at - interval '2 hours',
          least(t.previous_end + interval '4 hours', t.previous_end + (t.starts_at - t.previous_end) / 2))
      END AS opens_at,
      CASE WHEN t.break_end IS NOT NULL THEN t.ends_at + (t.break_end - t.ends_at) / 2
        WHEN t.next_start IS NULL THEN t.ends_at + interval '4 hours'
        ELSE least(t.ends_at + interval '4 hours',
          greatest(t.next_start - interval '2 hours', t.ends_at + (t.next_start - t.ends_at) / 2))
      END AS closes_at,
      t.from_at + (t.to_at - t.from_at) / 2 AS middle
    FROM bounds AS t
    WINDOW d AS (PARTITION BY t.roster_day_id)
  ), part AS (
    -- The clock-out of the shift is judged once the shift is over; that of an earlier part once the part is.
    SELECT w.*, w.shift_end + interval '30 minutes' AS shift_judged_at,
      CASE WHEN w.is_last THEN w.shift_end ELSE w.block_end END + interval '30 minutes' AS judged_at
    FROM window_ AS w
  ), punch AS (
    SELECT r.raw_punch_id, r.punched_at, w.roster_day_id, w.block_no, w.work_date
    FROM hr.raw_punch AS r
    JOIN account AS a ON a.punch_device_id = r.punch_device_id AND a.device_user_no = r.device_user_no
    CROSS JOIN person AS p
    LEFT JOIN part AS w ON r.punched_at >= w.opens_at AND r.punched_at < w.closes_at
    WHERE r.punched_at >= (p.first_day - 2)::timestamp AT TIME ZONE 'Asia/Taipei'
      AND r.punched_at < (p.last_day + 3)::timestamp AT TIME ZONE 'Asia/Taipei'
  ), claimed AS (
    SELECT w.roster_day_id, w.work_date, w.block_no, w.block_start, w.block_end, w.break_start, w.break_end, w.is_first,
      w.is_last, w.starts_at, w.ends_at, w.middle, w.on_leave, c.n, c.first_at, c.last_at,
      c.first_id, c.last_id, date_trunc('minute', c.first_at) AS first_min, date_trunc('minute', c.last_at) AS last_min,
      CASE WHEN now() < w.block_start THEN 'upcoming' WHEN now() < w.judged_at THEN 'open'
        WHEN y.synced_at < w.judged_at THEN 'syncing' ELSE 'closed' END AS phase,
      CASE WHEN now() < w.shift_start THEN 'upcoming' WHEN now() < w.shift_judged_at THEN 'open'
        WHEN y.synced_at < w.shift_judged_at THEN 'syncing' ELSE 'closed' END AS shift_phase
    FROM part AS w
    CROSS JOIN sync AS y
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, min(u.punched_at) AS first_at, max(u.punched_at) AS last_at,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at, u.raw_punch_id))[1] AS first_id,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at DESC, u.raw_punch_id DESC))[1] AS last_id
      FROM punch AS u
      WHERE u.roster_day_id = w.roster_day_id AND u.block_no = w.block_no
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
  ), fixed AS (
    SELECT p.roster_day_id, p.block_no,
      coalesce(b.in_at, CASE WHEN p.is_first THEN f.in_at END) AS in_at,
      coalesce(b.in_case, CASE WHEN p.is_first THEN f.in_case END) AS in_case,
      coalesce(a.out_at, CASE WHEN p.is_last THEN f.out_at END) AS out_at,
      coalesce(a.out_case, CASE WHEN p.is_last THEN f.out_case END) AS out_case
    FROM paired AS p
    LEFT JOIN fix AS f ON f.work_date = p.work_date
    LEFT JOIN fix_break AS b ON b.work_date = p.work_date AND b.break_start = p.break_start AND b.break_end = p.block_start
    LEFT JOIN fix_break AS a ON a.work_date = p.work_date AND a.break_start = p.block_end AND a.break_end = p.break_end
  ), judged AS (
    -- An approved correction decides its end; the punch judged for that end before becomes an extra punch.
    SELECT p.roster_day_id, p.block_no, p.is_first, p.is_last, p.on_leave, p.phase, p.shift_phase,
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
    JOIN fixed AS f ON f.roster_day_id = p.roster_day_id AND f.block_no = p.block_no
  ), whole AS (
    SELECT j.roster_day_id, min(j.shift_phase) AS phase,
      (array_agg(j.clock_in) FILTER (WHERE j.is_first))[1] AS clock_in,
      (array_agg(j.clock_out) FILTER (WHERE j.is_last))[1] AS clock_out
    FROM judged AS j
    GROUP BY j.roster_day_id
  ), between_ AS (
    -- Each break with the clock-out before it and the clock-in after it, and where the part before it stands. An end that
    -- leave takes, or that leave makes the first or the last of the shift, is left out.
    SELECT r.roster_day_id, jsonb_agg(jsonb_strip_nulls(jsonb_build_object('no', r.break_no, 'start', r.starts_at,
      'end', r.ends_at, 'phase', o.phase, 'out', o.clock_out, 'in', i.clock_in)) ORDER BY r.break_no) AS breaks
    FROM rest AS r
    LEFT JOIN judged AS o ON o.roster_day_id = r.roster_day_id AND o.block_no = r.break_no - 1
      AND NOT o.on_leave AND NOT o.is_last
    LEFT JOIN judged AS i ON i.roster_day_id = r.roster_day_id AND i.block_no = r.break_no
      AND NOT i.on_leave AND NOT i.is_first
    WHERE o.roster_day_id IS NOT NULL OR i.roster_day_id IS NOT NULL
    GROUP BY r.roster_day_id
  ), day_shift AS (
    SELECT s.work_date AS on_date, jsonb_strip_nulls(jsonb_build_object('kind', s.day_kind, 'code', s.shift_code,
        'name', s.shift_name, 'segments', s.segments, 'start', s.starts_at, 'end', s.ends_at, 'phase', j.phase,
        'in', j.clock_in, 'out', j.clock_out, 'breaks', k.breaks,
        'leave', CASE WHEN b.roster_day_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'approved', CASE WHEN b.approved <> '{}'::tstzmultirange THEN jsonb_build_object(
            'minutes', (SELECT sum(extract(epoch FROM upper(x) - lower(x)))::integer / 60 FROM unnest(b.approved) AS x),
            'whole', b.remaining = '{}'::tstzmultirange, 'types', to_jsonb(b.types)) END,
          'pending', CASE WHEN b.pending IS NOT NULL THEN jsonb_build_object('caseIds', to_jsonb(b.pending),
            'whole', b.unasked = '{}'::tstzmultirange) END)) END)) AS shift
    FROM shift AS s
    LEFT JOIN whole AS j ON j.roster_day_id = s.roster_day_id
    LEFT JOIN between_ AS k ON k.roster_day_id = s.roster_day_id
    LEFT JOIN absence AS b ON b.roster_day_id = s.roster_day_id
  ), day_punch AS (
    SELECT coalesce(u.work_date, (u.punched_at AT TIME ZONE 'Asia/Taipei')::date) AS on_date,
      jsonb_agg(jsonb_build_object('at', u.punched_at,
        'role', CASE u.raw_punch_id WHEN j.in_id THEN 'in' WHEN j.out_id THEN 'out' ELSE 'extra' END)
        ORDER BY u.punched_at, u.raw_punch_id) AS punches
    FROM punch AS u
    LEFT JOIN judged AS j ON j.roster_day_id = u.roster_day_id AND j.block_no = u.block_no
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

CREATE OR REPLACE FUNCTION hr.punch_correction_state(p_employee integer, p_from date, p_to date)
 RETURNS TABLE(work_date date, day jsonb, apply text[], pending jsonb, approved text[])
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH days AS (
    SELECT (d->>'date')::date AS work_date, d AS day
    FROM jsonb_array_elements(hr.attendance_shifts(p_employee, p_from, p_to)->'days') AS d
    WHERE d->'shift'->>'kind' = 'work' AND d->'shift' ? 'in' AND d->'shift' ? 'out'
      AND NOT coalesce((d->'shift'->'leave'->'pending'->>'whole')::boolean, false)
  ), points AS (
    -- Every end judged for the day in order of time: in, out1 and in1 around the first break, and so on, out. phase is
    -- that of the part of the shift the end closes.
    SELECT d.work_date, e.n, e.endpoint, e.point, e.phase
    FROM days AS d
    CROSS JOIN LATERAL (
      SELECT 0 AS n, 'in' AS endpoint, d.day->'shift'->'in' AS point, d.day->'shift'->>'phase' AS phase
      UNION ALL
      SELECT (b->>'no')::integer * 2 - 1, 'out' || (b->>'no'), b->'out', b->>'phase'
      FROM jsonb_array_elements(d.day->'shift'->'breaks') AS b WHERE b ? 'out'
      UNION ALL
      SELECT (b->>'no')::integer * 2, 'in' || (b->>'no'), b->'in', NULL
      FROM jsonb_array_elements(d.day->'shift'->'breaks') AS b WHERE b ? 'in'
      UNION ALL
      SELECT 2147483647, 'out', d.day->'shift'->'out', d.day->'shift'->>'phase'
    ) AS e
  )
  SELECT d.work_date, d.day,
    ARRAY(
      SELECT p.endpoint FROM points AS p
      WHERE p.work_date = d.work_date AND NOT p.point ? 'pendingCaseId'
        AND NOT coalesce((p.point->>'corrected')::boolean, false)
        AND CASE WHEN p.endpoint LIKE 'in%' THEN p.point->>'state' IN ('late', 'missing')
          ELSE p.phase = 'closed' AND p.point->>'state' IN ('early', 'missing') END
      ORDER BY p.n
    ),
    coalesce((SELECT jsonb_object_agg(p.endpoint, p.point->>'pendingCaseId') FROM points AS p
      WHERE p.work_date = d.work_date AND p.point ? 'pendingCaseId'), '{}'::jsonb),
    ARRAY(SELECT p.endpoint FROM points AS p
      WHERE p.work_date = d.work_date AND (p.point->>'corrected')::boolean ORDER BY p.endpoint)
  FROM days AS d
$function$;

CREATE OR REPLACE FUNCTION hr.punch_correction_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  first_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '1 month')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  v_month date;
  v_date date;
  v_in timestamptz;
  v_out timestamptz;
  v_starts timestamptz;
  v_ends timestamptz;
  v_note text;
  v_previous bigint;
  v_case bigint;
  v_body jsonb;
  v_state record;
  v_breaks jsonb;
  v_asked jsonb;
  v_at timestamptz;
  v_last timestamptz;
  v_listed jsonb;
  v_break jsonb;
  v_from timestamptz;
  v_to timestamptz;
  v_route record;
  v_end text;
BEGIN
  IF operation = 'corrections' THEN
    IF coalesce(p_request->>'month', '') !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422, '請檢查補打卡月份。');
    END IF;
    v_month := (p_request->>'month' || '-01')::date;
    IF v_month NOT IN (first_month, this_month) THEN
      RETURN hr.roster_approval_error(422, '只能查看本月與上個月的補打卡。');
    END IF;
    RETURN (
      SELECT jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'today', today,
        'firstMonth', to_char(first_month, 'YYYY-MM'), 'lastMonth', to_char(this_month, 'YYYY-MM'),
        'hasAccount', EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = p_actor),
        'exempt', NOT e.attendance_required,
        'shifts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', s.work_date, 'shift', s.day->'shift', 'apply', to_jsonb(s.apply),
            'pending', s.pending) ORDER BY s.work_date)
          FROM hr.punch_correction_state(p_actor, v_month, (v_month + interval '1 month')::date - 1) AS s
          WHERE cardinality(s.apply) > 0
        ), '[]'::jsonb),
        'applications', coalesce((
          SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text, 'date', c.work_date, 'status', a.status,
            'assignee', (
              SELECT n.name FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
              WHERE a.status = 'submitted' AND s.case_id = a.case_id AND s.action = 'approve' AND s.status = 'waiting'
              ORDER BY s.position LIMIT 1),
            'shift', c.snapshot->'shift', 'inAt', c.in_at, 'outAt', c.out_at, 'submittedAt', a.submitted_at,
            'blockReason', a.block_reason) || CASE WHEN EXISTS (SELECT 1 FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)
              THEN jsonb_build_object('breaks', (
                SELECT jsonb_agg(jsonb_build_object('no', k.break_no, 'start', k.break_start, 'end', k.break_end,
                  'outAt', k.out_at, 'inAt', k.in_at) ORDER BY k.break_no)
                FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)) ELSE '{}'::jsonb END
            ORDER BY a.submitted_at DESC, a.case_id DESC)
          FROM hr.punch_correction AS c JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_actor AND c.work_date BETWEEN v_month AND (v_month + interval '1 month')::date - 1
        ), '[]'::jsonb))
      FROM hr.employee AS e WHERE e.employee_id = p_actor
    );
  END IF;

  IF operation = 'correctionRoute' THEN
    SELECT * INTO v_route FROM hr.approval_personal_route(p_actor, 'punch_correction');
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

  IF operation = 'correctionSubmit' THEN
    IF coalesce(p_request->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN
      RETURN hr.roster_approval_error(422, '請檢查補打卡日期。');
    END IF;
    v_date := (p_request->>'date')::date;
    IF coalesce(p_request->>'inAt', '') !~ stamp AND p_request->>'inAt' IS NOT NULL
      OR coalesce(p_request->>'outAt', '') !~ stamp AND p_request->>'outAt' IS NOT NULL THEN
      RETURN hr.roster_approval_error(422, '請檢查補打卡時間。');
    END IF;
    v_in := (p_request->>'inAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    v_out := (p_request->>'outAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    -- The ends around the breaks of the shift, as breaks: [{no, outAt, inAt}], each break once and with a time.
    v_breaks := coalesce(p_request->'breaks', '[]'::jsonb);
    IF jsonb_typeof(v_breaks) <> 'array' OR jsonb_array_length(v_breaks) > 9 THEN
      RETURN hr.roster_approval_error(422, '請檢查補打卡時間。');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_breaks) AS b
        WHERE jsonb_typeof(b) <> 'object' OR coalesce(b->>'no', '') !~ '^[1-9]$'
          OR coalesce(b->>'outAt', b->>'inAt') IS NULL
          OR b->>'outAt' !~ stamp OR b->>'inAt' !~ stamp)
      OR (SELECT count(DISTINCT b->>'no') FROM jsonb_array_elements(v_breaks) AS b) <> jsonb_array_length(v_breaks) THEN
      RETURN hr.roster_approval_error(422, '請檢查補打卡時間。');
    END IF;
    IF v_in IS NULL AND v_out IS NULL AND jsonb_array_length(v_breaks) = 0 THEN
      RETURN hr.roster_approval_error(422, '請選擇要補打卡的上班或下班。');
    END IF;
    v_note := btrim(p_request->>'reason', ' ' || chr(9) || chr(10) || chr(13) || chr(12288));
    IF coalesce(char_length(v_note), 0) NOT BETWEEN 1 AND 200 THEN
      RETURN hr.roster_approval_error(422, '請填寫原因，最多 200 字。');
    END IF;
    IF v_date < first_month OR v_date >= (this_month + interval '1 month')::date THEN
      RETURN hr.roster_approval_error(422, '只能申請本月與上個月的補打卡。');
    END IF;
    IF p_request->>'previousCaseId' IS NOT NULL THEN
      IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request->>'previousCaseId')::bigint;
    END IF;

    -- One employee's corrections are sent one at a time, so the same end cannot be asked for twice at once.
    PERFORM pg_advisory_xact_lock(7101, p_actor);
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a JOIN hr.punch_correction AS c ON c.case_id = a.case_id
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.status = 'returned' AND c.work_date = v_date
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    SELECT * INTO v_state FROM hr.punch_correction_state(p_actor, v_date, v_date);
    IF NOT FOUND THEN
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(hr.attendance_shifts(p_actor, v_date, v_date)->'days') AS d
        WHERE (d->>'date')::date = v_date AND (coalesce((d->'shift'->'leave'->'approved'->>'whole')::boolean, false)
          OR coalesce((d->'shift'->'leave'->'pending'->>'whole')::boolean, false))
      ) THEN
        RETURN hr.roster_approval_error(422, '這班已請假，不需補打卡。');
      END IF;
      RETURN hr.roster_approval_error(422, '這天沒有需要補打卡的上班班次。');
    END IF;
    -- What is asked for by end: in, out1 and in1 around the first break, and so on, out.
    SELECT jsonb_strip_nulls(jsonb_build_object('in', v_in, 'out', v_out)) || coalesce(jsonb_object_agg(e.endpoint,
      e.stamped::timestamp AT TIME ZONE 'Asia/Taipei') FILTER (WHERE e.stamped IS NOT NULL), '{}'::jsonb)
    INTO v_asked
    FROM jsonb_array_elements(v_breaks) AS b
    CROSS JOIN LATERAL (VALUES ('out' || (b->>'no'), b->>'outAt'), ('in' || (b->>'no'), b->>'inAt')) AS e(endpoint, stamped);
    FOR v_end IN SELECT k FROM jsonb_object_keys(v_asked) AS k
      ORDER BY CASE k WHEN 'in' THEN 0 WHEN 'out' THEN 99 ELSE right(k, 1)::integer * 2 - (k LIKE 'out%')::integer END LOOP
      IF v_state.pending ? v_end THEN RETURN hr.roster_approval_error(409, '這一端已有簽核中的申請。'); END IF;
      IF v_end = ANY(v_state.approved) THEN
        RETURN hr.roster_approval_error(422, '這一端已核准補打卡，不能再申請。');
      END IF;
      IF NOT v_end = ANY(v_state.apply) THEN
        IF v_end = 'out' AND v_state.day->'shift'->>'phase' <> 'closed' THEN
          RETURN hr.roster_approval_error(422, '下班要在班次結束 30 分鐘後才能申請。');
        END IF;
        IF v_end = 'in' AND v_state.day->'shift'->'in'->>'state' IN ('pending', 'syncing') THEN
          RETURN hr.roster_approval_error(422, '上班缺卡要在班次結束 30 分鐘後才能申請。');
        END IF;
        IF v_end ~ '\d$' THEN
          SELECT b INTO v_break FROM jsonb_array_elements(v_state.day->'shift'->'breaks') AS b WHERE b->>'no' = right(v_end, 1);
          IF v_end LIKE 'out%' AND v_break ? 'out' AND v_break->>'phase' <> 'closed'
            OR v_end LIKE 'in%' AND v_break->'in'->>'state' IN ('pending', 'syncing') THEN
            RETURN hr.roster_approval_error(422, '中間的下班與上班要在該時段結束 30 分鐘後才能申請。');
          END IF;
        END IF;
        RETURN hr.roster_approval_error(422, '這一端沒有需要補打卡的問題。');
      END IF;
    END LOOP;

    v_starts := (v_state.day->'shift'->>'start')::timestamptz;
    v_ends := (v_state.day->'shift'->>'end')::timestamptz;
    v_listed := coalesce(v_state.day->'shift'->'breaks', '[]'::jsonb);
    IF v_in < v_starts - interval '2 hours' OR v_in >= v_ends THEN
      RETURN hr.roster_approval_error(422, '上班時間要在班次開始前 2 小時到班次結束之間。');
    END IF;
    IF v_out <= v_starts OR v_out > v_ends + interval '4 hours' THEN
      RETURN hr.roster_approval_error(422, '下班時間要在班次開始後到班次結束後 4 小時之間。');
    END IF;
    IF v_in >= v_out THEN RETURN hr.roster_approval_error(422, '上班時間要早於下班時間。'); END IF;
    IF jsonb_array_length(v_listed) > 0 THEN
      -- With breaks, each end stays within the parts of the shift beside it: the clock-in before the first break, the
      -- clock-out after the last, those around a break between the break before and the one after. All in order of time.
      IF v_in >= (v_listed->0->>'start')::timestamptz OR v_out <= (v_listed->-1->>'end')::timestamptz THEN
        RETURN hr.roster_approval_error(422, '補打卡時間超出該次上班或下班可申請的範圍。');
      END IF;
      v_last := v_in;
      FOR v_break, v_from, v_to IN
        SELECT b, coalesce((lag(b) OVER w->>'end')::timestamptz, v_starts), coalesce((lead(b) OVER w->>'start')::timestamptz, v_ends)
        FROM jsonb_array_elements(v_listed) AS b WINDOW w AS (ORDER BY (b->>'no')::integer)
        ORDER BY (b->>'no')::integer
      LOOP
        v_at := (v_asked->>('out' || (v_break->>'no')))::timestamptz;
        IF v_at <= v_from OR v_at > (v_break->>'end')::timestamptz THEN
          RETURN hr.roster_approval_error(422, '補打卡時間超出該次上班或下班可申請的範圍。');
        END IF;
        IF v_at <= v_last THEN RETURN hr.roster_approval_error(422, '補打卡時間要依上下班的先後順序。'); END IF;
        v_last := coalesce(v_at, v_last);
        v_at := (v_asked->>('in' || (v_break->>'no')))::timestamptz;
        IF v_at < (v_break->>'start')::timestamptz OR v_at >= v_to THEN
          RETURN hr.roster_approval_error(422, '補打卡時間超出該次上班或下班可申請的範圍。');
        END IF;
        IF v_at <= v_last THEN RETURN hr.roster_approval_error(422, '補打卡時間要依上下班的先後順序。'); END IF;
        v_last := coalesce(v_at, v_last);
      END LOOP;
      IF v_out <= v_last THEN RETURN hr.roster_approval_error(422, '補打卡時間要依上下班的先後順序。'); END IF;
    END IF;
    IF greatest(v_in, v_out, v_last) > statement_timestamp() THEN
      RETURN hr.roster_approval_error(422, '補打卡時間不能晚於現在。');
    END IF;

    BEGIN
      v_case := hr.approval_case_open(p_actor, 'punch_correction', v_previous, p_switch);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.punch_correction(case_id, employee_id, work_date, snapshot, shift_start, shift_end, in_at, out_at,
      reason)
    VALUES (v_case, p_actor, v_date, v_state.day, v_starts, v_ends, v_in, v_out, v_note);
    INSERT INTO hr.punch_correction_break(case_id, break_no, break_start, break_end, out_at, in_at)
    SELECT v_case, (b->>'no')::smallint, (b->>'start')::timestamptz, (b->>'end')::timestamptz,
      (v_asked->>('out' || (b->>'no')))::timestamptz, (v_asked->>('in' || (b->>'no')))::timestamptz
    FROM jsonb_array_elements(v_listed) AS b
    WHERE v_asked ?| ARRAY['out' || (b->>'no'), 'in' || (b->>'no')];
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('correctionWithdraw', 'correctionCase') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'correctionWithdraw' THEN
      IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type = 'punch_correction') THEN
        RETURN hr.roster_approval_error(404, '找不到這件補打卡申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    v_body := hr.punch_correction_detail(p_actor, v_case);
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件補打卡申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查補打卡操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '補打卡資料格式有誤。');
END;
$function$;

CREATE OR REPLACE FUNCTION hr.punch_correction_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('correction', jsonb_build_object('date', c.work_date,
    'shift', c.snapshot->'shift', 'punches', coalesce(c.snapshot->'punches', '[]'::jsonb),
    'inAt', c.in_at, 'outAt', c.out_at, 'reason', c.reason) || CASE WHEN EXISTS (SELECT 1 FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)
      THEN jsonb_build_object('breaks', (
        SELECT jsonb_agg(jsonb_build_object('no', k.break_no, 'start', k.break_start, 'end', k.break_end,
          'outAt', k.out_at, 'inAt', k.in_at) ORDER BY k.break_no)
        FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)) ELSE '{}'::jsonb END)
  FROM hr.punch_correction AS c
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, c.case_id) AS body) AS v
  WHERE c.case_id = p_case AND v.body IS NOT NULL
$function$;

CREATE OR REPLACE FUNCTION hr.punch_correction_card(p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'date', c.work_date, 'shift', c.snapshot->'shift', 'inAt', c.in_at, 'outAt', c.out_at,
    'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
    || CASE WHEN EXISTS (SELECT 1 FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)
      THEN jsonb_build_object('breaks', (
        SELECT jsonb_agg(jsonb_build_object('no', k.break_no, 'start', k.break_start, 'end', k.break_end,
          'outAt', k.out_at, 'inAt', k.in_at) ORDER BY k.break_no)
        FROM hr.punch_correction_break AS k WHERE k.case_id = c.case_id)) ELSE '{}'::jsonb END
  FROM hr.approval_case AS a
  JOIN hr.punch_correction AS c ON c.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$function$;

CREATE OR REPLACE FUNCTION hr.home_attention_items(p_personal integer, p_own integer, p_due_day integer, p_card text)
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
  seen timestamptz;
  result jsonb := '{}'::jsonb;
BEGIN
  IF p_personal IS NOT NULL THEN
    -- One item a day, newest first: the ends with no punch, the correction returned for the day, or both.
    IF p_card IS NULL OR p_card = 'corrections' THEN
      result := result || jsonb_build_object('corrections', (
        WITH missing AS (
          SELECT s.work_date, s.day->'shift' AS shift, g.ends
          FROM hr.employee AS e
          CROSS JOIN LATERAL hr.punch_correction_state(e.employee_id, last_month, next_month - 1) AS s
          -- An end around a break is named by the break's number, as out1 and in1; the shift then says when the break is.
          CROSS JOIN LATERAL (
            SELECT jsonb_agg(a.endpoint ORDER BY a.n) AS ends FROM unnest(s.apply) WITH ORDINALITY AS a(endpoint, n)
            WHERE CASE WHEN a.endpoint IN ('in', 'out') THEN s.day->'shift'->a.endpoint->>'state' = 'missing'
              ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(s.day->'shift'->'breaks') AS b
                WHERE b->>'no' = right(a.endpoint, 1) AND b->rtrim(a.endpoint, '0123456789')->>'state' = 'missing') END
          ) AS g
          WHERE e.employee_id = p_personal AND e.attendance_required
            AND EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = e.employee_id)
            AND g.ends IS NOT NULL
        ), returned AS (
          SELECT DISTINCT ON (c.work_date) c.work_date, c.snapshot->'shift' AS shift, a.case_id
          FROM hr.punch_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_personal AND c.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.punch_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.employee_id = c.employee_id AND l.work_date = c.work_date AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
          ORDER BY c.work_date, a.case_id DESC
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object('date', work_date, 'shift', jsonb_strip_nulls(jsonb_build_object(
            'kind', x.shift->'kind', 'code', x.shift->'code', 'name', x.shift->'name',
            'breaks', (SELECT jsonb_agg(jsonb_build_object('no', b->'no', 'start', b->'start', 'end', b->'end')
              ORDER BY (b->>'no')::integer) FROM jsonb_array_elements(x.shift->'breaks') AS b))),
          'missing', coalesce(m.ends, '[]'::jsonb), 'caseId', r.case_id::text, 'reason', (
            SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = r.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY work_date DESC), '[]'::jsonb)
        FROM missing AS m FULL JOIN returned AS r USING (work_date)
        CROSS JOIN LATERAL (SELECT coalesce(m.shift, r.shift) AS shift) AS x));
    END IF;

    -- What colleagues ask this person to agree to, then the requests returned to them that can still be sent again.
    IF p_card IS NULL OR p_card = 'leave' THEN
      result := result || jsonb_build_object('leave', (
        SELECT coalesce(jsonb_agg(i.item ORDER BY i.part, i.at, i.case_id), '[]'::jsonb) FROM (
          SELECT 1 AS part, a.submitted_at AS at, a.case_id,
            jsonb_build_object('kind', 'confirm', 'caseId', a.case_id::text) AS item
          FROM hr.approval_case AS a
          WHERE a.status = 'submitted' AND EXISTS (SELECT 1 FROM hr.approval_case_step AS s
            WHERE s.case_id = a.case_id AND s.employee_id = p_personal AND s.action = 'confirm' AND s.status = 'waiting')
          UNION ALL
          SELECT 2, a.closed_at, a.case_id,
            CASE a.case_type WHEN 'leave' THEN hr.leave_request_card(a.case_id)
              WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) ELSE hr.shift_swap_card(a.case_id) END
              - ARRAY['applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason', 'late']
              || jsonb_build_object('reason', (
                SELECT ev.reason FROM hr.approval_case_event AS ev
                WHERE ev.case_id = a.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          FROM hr.approval_case AS a
          LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
          LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
          LEFT JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
          WHERE a.employee_id = p_personal AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND CASE a.case_type
              WHEN 'leave' THEN CASE WHEN l.by_day THEN (l.starts_at AT TIME ZONE 'Asia/Taipei')::date ELSE coalesce(
                (SELECT min((x->>'date')::date) FROM jsonb_array_elements(l.shifts) AS x),
                (l.starts_at AT TIME ZONE 'Asia/Taipei')::date) END >= today - 7
              WHEN 'leave_cancel' THEN (x.before_ends_at AT TIME ZONE 'Asia/Taipei')::date >= today - 7 AND EXISTS (
                SELECT 1 FROM hr.approval_case AS o WHERE o.case_id = x.leave_case_id AND o.status = 'approved')
                AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS y JOIN hr.approval_case AS b ON b.case_id = y.case_id
                  WHERE y.leave_case_id = x.leave_case_id AND y.case_id > x.case_id AND b.status IN ('submitted', 'approved'))
              ELSE w.work_date >= today END
        ) AS i));
    END IF;

    -- Next month's roster not sent yet, from the 19th, and this or next month's once returned.
    IF p_card IS NULL OR p_card = 'roster' THEN
      result := result || jsonb_build_object('roster', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('month', to_char(p.month_start, 'YYYY-MM'),
          'unitId', e.department_id, 'employeeId', e.employee_id, 'status', m.status,
          'reason', CASE WHEN m.status = 'returned' THEN m.reason END)
          ORDER BY p.month_start), '[]'::jsonb)
        FROM hr.employee AS e
        CROSS JOIN (VALUES (this_month), (next_month)) AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members(e.department_id, p.month_start, true) AS m
        WHERE e.employee_id = p_personal AND m.employee_id = e.employee_id
          AND (m.status = 'returned' OR (p.month_start = next_month AND m.status = 'draft'
            AND today >= this_month + 18))));
    END IF;
  END IF;

  IF p_own IS NOT NULL THEN
    IF p_card IS NULL OR p_card = 'profile' THEN
      result := result || jsonb_build_object('profile', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('section', latest.section, 'caseId', latest.case_id::text,
          'reason', (SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = latest.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY array_position(ARRAY['contact', 'education', 'licenses'], latest.section::text)), '[]'::jsonb)
        FROM (
          SELECT DISTINCT ON (c.section) c.section, a.case_id, a.status, a.closed_at
          FROM hr.profile_change AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_own
          ORDER BY c.section, a.case_id DESC
        ) AS latest
        WHERE latest.status = 'returned' AND latest.closed_at >= returned_since));
    END IF;

    -- What others added or changed since this person last opened the calendar, by date.
    IF p_card IS NULL OR p_card = 'calendar' THEN
      SELECT s.seen_at INTO seen FROM hr.home_feature_seen AS s WHERE s.employee_id = p_own AND s.feature = 'calendar';
      seen := coalesce(seen, went_live);
      result := result || jsonb_build_object('calendar', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('entryId', c.entry_id::text, 'kind', c.kind, 'title', c.title,
          'startDate', c.start_date, 'endDate', c.end_date, 'change',
          CASE WHEN c.created_at > seen AND c.created_by_employee_id IS DISTINCT FROM p_own THEN 'added' ELSE 'changed' END)
          ORDER BY c.start_date, c.entry_id), '[]'::jsonb)
        FROM hr.calendar_entry AS c
        WHERE c.deleted_at IS NULL AND c.updated_by_employee_id IS DISTINCT FROM p_own AND c.updated_at > seen));
    END IF;
  END IF;
  RETURN result;
END;
$function$;

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['TABLE hr.punch_correction_break', 'FUNCTION hr.shift_breaks(tstzmultirange, date)'] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
END;
$permissions$;

RESET ROLE;
