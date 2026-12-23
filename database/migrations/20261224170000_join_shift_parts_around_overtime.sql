SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Approved overtime that fills a break of 3 hours or more inside a shift, up to 30 minutes at a time, joins the parts
-- around it: the employee stays on, so the break is not punched and the overtime counts as approved.
-- * New function hr.punched_breaks gives the breaks of hr.shift_breaks that are still punched.
-- * hr.attendance_shifts and hr.overtime_results take their breaks from it, one line in each. Shifts without approved
--   overtime inside such a break are judged as before.
-- No table is changed and no row is written.

-- The breaks of a shift that are punched, numbered from 1: those that approved overtime, and that of the case p_extra
-- whatever its status, leaves open for more than 30 minutes at a stretch.
CREATE FUNCTION hr.punched_breaks(p_employee integer, p_worked tstzmultirange, p_date date, p_extra bigint)
RETURNS TABLE(break_no integer, starts_at timestamptz, ends_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT row_number() OVER (ORDER BY k.starts_at)::integer, k.starts_at, k.ends_at
  FROM hr.shift_breaks(p_worked, p_date) AS k
  WHERE EXISTS (
    SELECT 1
    FROM unnest(tstzmultirange(tstzrange(k.starts_at, k.ends_at)) - coalesce((
      SELECT range_agg(tstzrange(o.starts_at, o.ends_at))
      FROM hr.overtime_request AS o
      JOIN hr.approval_case AS a ON a.case_id = o.case_id
      WHERE o.employee_id = p_employee AND o.work_date BETWEEN p_date - 1 AND p_date + 1
        AND (a.status = 'approved' OR o.case_id = p_extra)), '{}'::tstzmultirange)) AS open
    WHERE upper(open) - lower(open) > interval '30 minutes')
$function$;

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
    CROSS JOIN LATERAL hr.punched_breaks(p_employee, s.worked, s.work_date, NULL) AS k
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
        THEN b.remaining * tstzmultirange(tstzrange(k.starts_at, k.ends_at)) END AS remaining
    FROM block AS k
    LEFT JOIN absence AS b ON b.roster_day_id = k.roster_day_id
  ), bounds AS (
    -- Partial approved leave judges a part by the time left; leave throughout leaves nothing to judge.
    SELECT t.*, coalesce(lower(t.remaining), t.starts_at) AS from_at, coalesce(upper(t.remaining), t.ends_at) AS to_at,
      coalesce(t.remaining = '{}'::tstzmultirange, false) AS on_leave
    FROM timed AS t
  ), ask AS (
    SELECT o.case_id, o.starts_at, o.ends_at, lag(o.ends_at) OVER (ORDER BY o.starts_at, o.case_id) AS previous_end
    FROM hr.overtime_request AS o
    JOIN hr.approval_case AS a ON a.case_id = o.case_id AND a.status = 'approved'
    CROSS JOIN person AS p
    WHERE o.employee_id = p_employee AND o.work_date BETWEEN p.first_day - 1 AND p.last_day + 1
  ), run AS (
    SELECT k.starts_at, k.ends_at, count(*) FILTER (WHERE k.previous_end IS NULL
      OR k.starts_at - k.previous_end >= interval '3 hours'
      OR EXISTS (SELECT 1 FROM bounds AS b WHERE NOT b.on_leave AND b.from_at < k.starts_at AND b.to_at > k.previous_end))
      OVER (ORDER BY k.starts_at, k.case_id) AS run_no
    FROM ask AS k
  ), chain AS (
    -- Approved overtime joins the shifts as in hr.overtime_results: pieces less than 3 hours apart run on, and join the
    -- nearer part of a shift less than 3 hours away, the earlier of two equally near.
    SELECT c.starts_at, c.ends_at, n.roster_day_id, n.block_no
    FROM (SELECT min(r.starts_at) AS starts_at, max(r.ends_at) AS ends_at FROM run AS r GROUP BY r.run_no) AS c
    LEFT JOIN LATERAL (
      SELECT g.roster_day_id, g.block_no
      FROM (SELECT b.roster_day_id, b.block_no, b.from_at,
          greatest(b.from_at - c.ends_at, c.starts_at - b.to_at, interval '0') AS gap
        FROM bounds AS b WHERE NOT b.on_leave) AS g
      WHERE g.gap < interval '3 hours'
      ORDER BY g.gap, g.from_at LIMIT 1
    ) AS n ON true
  ), stay AS (
    -- How long each part is stayed for: its own time and that of the overtime joining it.
    SELECT b.*, least(b.starts_at, c.starts_at) AS stay_start, greatest(b.ends_at, c.ends_at) AS stay_end
    FROM bounds AS b
    LEFT JOIN (
      SELECT k.roster_day_id, k.block_no, min(k.starts_at) AS starts_at, max(k.ends_at) AS ends_at
      FROM chain AS k WHERE k.roster_day_id IS NOT NULL GROUP BY k.roster_day_id, k.block_no
    ) AS c ON c.roster_day_id = b.roster_day_id AND c.block_no = b.block_no
  ), beside AS (
    -- The nearest part before and after. A side that overtime moves out also stops at overtime on its own.
    SELECT s.*,
      greatest(lag(s.stay_end) OVER w, CASE WHEN s.stay_start < s.starts_at THEN (SELECT max(k.ends_at) FROM chain AS k
        WHERE k.roster_day_id IS NULL AND k.ends_at <= s.stay_start) END) AS previous_end,
      least(lead(s.stay_start) OVER w, CASE WHEN s.stay_end > s.ends_at THEN (SELECT min(k.starts_at) FROM chain AS k
        WHERE k.roster_day_id IS NULL AND k.starts_at >= s.stay_end) END) AS next_start
    FROM stay AS s
    WINDOW w AS (ORDER BY s.starts_at)
  ), window_ AS (
    SELECT t.roster_day_id, t.work_date, t.shift_start, t.shift_end, t.block_no, t.starts_at AS block_start,
      t.ends_at AS block_end, t.break_start, t.break_end, t.from_at AS starts_at, t.to_at AS ends_at, t.on_leave,
      t.stay_end,
      -- The first and the last part left to work hold the clock-in and the clock-out of the shift.
      t.block_no = min(t.block_no) FILTER (WHERE NOT t.on_leave) OVER d AS is_first,
      t.block_no = max(t.block_no) FILTER (WHERE NOT t.on_leave) OVER d AS is_last,
      -- Inside a shift a punch goes to the nearer part. Where the windows of neighbouring shifts overlap, a punch in the
      -- overlap goes to the nearer shift.
      CASE WHEN t.break_start IS NOT NULL THEN t.previous_end + (t.stay_start - t.previous_end) / 2
        WHEN t.previous_end IS NULL THEN t.stay_start - interval '2 hours'
        ELSE greatest(t.stay_start - interval '2 hours',
          least(t.previous_end + interval '4 hours', t.previous_end + (t.stay_start - t.previous_end) / 2))
      END AS opens_at,
      CASE WHEN t.break_end IS NOT NULL THEN t.stay_end + (t.next_start - t.stay_end) / 2
        WHEN t.next_start IS NULL THEN t.stay_end + interval '4 hours'
        ELSE least(t.stay_end + interval '4 hours',
          greatest(t.next_start - interval '2 hours', t.stay_end + (t.next_start - t.stay_end) / 2))
      END AS closes_at,
      t.from_at + (t.to_at - t.from_at) / 2 AS middle
    FROM beside AS t
    WINDOW d AS (PARTITION BY t.roster_day_id)
  ), part AS (
    -- The clock-out of the shift is judged once the shift is over; that of an earlier part once the part is. Overtime that
    -- follows on puts off either to its own end.
    SELECT w.*, greatest(w.shift_end, max(w.stay_end) OVER (PARTITION BY w.roster_day_id)) + interval '30 minutes'
        AS shift_judged_at,
      greatest(CASE WHEN w.is_last THEN w.shift_end ELSE w.block_end END, w.stay_end) + interval '30 minutes' AS judged_at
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

CREATE OR REPLACE FUNCTION hr.overtime_results(p_employee integer, p_from date, p_to date, p_extra bigint)
 RETURNS TABLE(case_id bigint, work_date date, result jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH person AS (
    -- Two days beyond each end as well, so neighbouring shifts and overtime keep their own punches.
    SELECT e.attendance_required, least(p_from, x.work_date) - 2 AS first_day, greatest(p_to, x.work_date) + 2 AS last_day
    FROM hr.employee AS e
    LEFT JOIN hr.overtime_request AS x ON x.case_id = p_extra AND x.employee_id = e.employee_id
    WHERE e.employee_id = p_employee
  ), account AS (
    SELECT m.punch_device_id, m.device_user_no
    FROM hr.employee_device_mapping AS m
    WHERE m.employee_id = p_employee
  ), sync AS (
    -- As in hr.attendance_shifts: the time up to which every active device holding one of the accounts has reported.
    SELECT EXISTS (SELECT 1 FROM account) AS has_account,
      (SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_and(d.last_seen_at IS NOT NULL) THEN min(d.last_seen_at)
          ELSE '-infinity' END
        FROM hr.punch_device AS d
        WHERE d.is_active AND d.punch_device_id IN (SELECT a.punch_device_id FROM account AS a)) AS synced_at
  ), roster AS (
    SELECT DISTINCT ON (d.work_date) d AS roster_row, d.work_date, d.day_kind
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    CROSS JOIN person AS p
    WHERE d.employee_id = p_employee AND v.status = 'effective' AND d.work_date BETWEEN p.first_day AND p.last_day
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ), shift AS (
    SELECT g.work_date, g.worked, g.worked - coalesce((
        SELECT range_agg(hr.leave_taken(l, g.work_date))
        FROM hr.leave_request AS l
        JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
        WHERE l.employee_id = p_employee), '{}'::tstzmultirange) AS remaining
    FROM (
      SELECT r.work_date, range_agg(tstzrange(s.starts_at, s.ends_at)) AS worked
      FROM roster AS r
      CROSS JOIN LATERAL hr.roster_day_segments(r.roster_row) AS s
      WHERE r.day_kind = 'work'
      GROUP BY r.work_date
    ) AS g
  ), rest AS (
    SELECT s.work_date, k.break_no, k.starts_at, k.ends_at
    FROM shift AS s CROSS JOIN LATERAL hr.punched_breaks(p_employee, s.worked, s.work_date, p_extra) AS k
  ), block AS (
    -- The parts of the shifts that are punched on their own, as far as approved leave leaves any of them.
    SELECT row_number() OVER (ORDER BY lower(c.remaining)) AS block_id, c.work_date, c.break_start, c.starts_at, c.ends_at,
      c.break_end, lower(c.remaining) AS from_at, upper(c.remaining) AS to_at,
      c.block_no = min(c.block_no) OVER d AS is_first, c.block_no = max(c.block_no) OVER d AS is_last
    FROM (
      SELECT s.work_date, n.block_no, b.starts_at AS break_start, coalesce(b.ends_at, lower(s.worked)) AS starts_at,
        coalesce(a.starts_at, upper(s.worked)) AS ends_at, a.ends_at AS break_end,
        s.remaining * tstzmultirange(tstzrange(coalesce(b.ends_at, lower(s.worked)),
          coalesce(a.starts_at, upper(s.worked)))) AS remaining
      FROM shift AS s
      CROSS JOIN LATERAL generate_series(0, (SELECT count(*)::integer FROM rest AS r WHERE r.work_date = s.work_date))
        AS n(block_no)
      LEFT JOIN rest AS b ON b.work_date = s.work_date AND b.break_no = n.block_no
      LEFT JOIN rest AS a ON a.work_date = s.work_date AND a.break_no = n.block_no + 1
    ) AS c
    WHERE c.remaining <> '{}'::tstzmultirange
    WINDOW d AS (PARTITION BY c.work_date)
  ), ask AS (
    SELECT o.case_id, o.work_date, o.starts_at, o.ends_at,
      lag(o.ends_at) OVER (ORDER BY o.starts_at, o.case_id) AS previous_end
    FROM hr.overtime_request AS o
    JOIN hr.approval_case AS a ON a.case_id = o.case_id
    CROSS JOIN person AS p
    WHERE o.employee_id = p_employee AND o.work_date BETWEEN p.first_day AND p.last_day
      AND (a.status = 'approved' OR o.case_id = p_extra)
  ), link AS (
    SELECT k.*, k.previous_end IS NULL OR k.starts_at - k.previous_end >= interval '3 hours'
      OR EXISTS (SELECT 1 FROM block AS b WHERE b.from_at < k.starts_at AND b.to_at > k.previous_end) AS starts_run
    FROM ask AS k
  ), run AS (
    SELECT l.*, count(*) FILTER (WHERE l.starts_run) OVER (ORDER BY l.starts_at, l.case_id) AS run_no
    FROM link AS l
  ), chain AS (
    -- Overtime less than 3 hours apart runs on without punches in between, and joins the nearer part of a shift less
    -- than 3 hours away, the earlier of two equally near.
    SELECT c.run_no, c.starts_at, c.ends_at, n.block_id
    FROM (SELECT r.run_no, min(r.starts_at) AS starts_at, max(r.ends_at) AS ends_at FROM run AS r GROUP BY r.run_no) AS c
    LEFT JOIN LATERAL (
      SELECT g.block_id
      FROM (SELECT b.block_id, b.from_at, greatest(b.from_at - c.ends_at, c.starts_at - b.to_at, interval '0') AS gap
        FROM block AS b) AS g
      WHERE g.gap < interval '3 hours'
      ORDER BY g.gap, g.from_at LIMIT 1
    ) AS n ON true
  ), stay AS (
    -- One stretch of attendance: a part of a shift with the overtime that joins it, or overtime on its own.
    SELECT s.block_id, s.run_no, s.starts_at, s.ends_at, lag(s.ends_at) OVER w AS previous_end,
      lead(s.starts_at) OVER w AS next_start
    FROM (
      SELECT u.block_id, u.run_no, min(u.starts_at) AS starts_at, max(u.ends_at) AS ends_at
      FROM (
        SELECT b.block_id, NULL::bigint AS run_no, b.from_at AS starts_at, b.to_at AS ends_at FROM block AS b
        UNION ALL
        SELECT c.block_id, CASE WHEN c.block_id IS NULL THEN c.run_no END, c.starts_at, c.ends_at FROM chain AS c
      ) AS u
      GROUP BY u.block_id, u.run_no
    ) AS s
    WINDOW w AS (ORDER BY s.starts_at, s.ends_at)
  ), item AS (
    SELECT r.case_id, r.work_date, r.starts_at, r.ends_at, s.starts_at AS stay_start, s.ends_at AS stay_end,
      s.starts_at + (s.ends_at - s.starts_at) / 2 AS middle,
      p.attendance_required AND (b.block_id IS NULL OR r.starts_at < b.from_at) AS needs_in,
      p.attendance_required AND (b.block_id IS NULL OR r.ends_at > b.to_at) AS needs_out,
      -- The window of a stretch, shared with its neighbours as in hr.attendance_shifts.
      CASE WHEN s.previous_end IS NULL THEN s.starts_at - interval '2 hours'
        ELSE greatest(s.starts_at - interval '2 hours',
          least(s.previous_end + interval '4 hours', s.previous_end + (s.starts_at - s.previous_end) / 2))
      END AS opens_at,
      CASE WHEN s.next_start IS NULL THEN s.ends_at + interval '4 hours'
        ELSE least(s.ends_at + interval '4 hours',
          greatest(s.next_start - interval '2 hours', s.ends_at + (s.next_start - s.ends_at) / 2))
      END AS closes_at,
      b.work_date AS block_date, b.break_start, b.starts_at AS block_start, b.ends_at AS block_end, b.break_end,
      b.is_first, b.is_last
    FROM run AS r
    JOIN chain AS c ON c.run_no = r.run_no
    JOIN stay AS s ON s.block_id = c.block_id OR (c.block_id IS NULL AND s.run_no = c.run_no)
    LEFT JOIN block AS b ON b.block_id = c.block_id
    CROSS JOIN person AS p
  ), phased AS (
    -- The clock-out closes the whole stretch, so it is judged once the stretch is over.
    SELECT i.*, CASE WHEN i.needs_out THEN i.stay_end ELSE i.ends_at END + interval '30 minutes' AS judged_at
    FROM item AS i
  ), own AS (
    SELECT c.overtime_case_id,
      (array_agg(c.in_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.in_at IS NOT NULL))[1] AS in_at,
      (array_agg(c.out_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.out_at IS NOT NULL))[1]
        AS out_at,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.in_at IS NOT NULL))[1]
        AS in_case,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.out_at IS NOT NULL))[1]
        AS out_case
    FROM hr.overtime_correction AS c
    JOIN hr.approval_case AS a ON a.case_id = c.case_id AND a.status IN ('submitted', 'approved')
    WHERE c.overtime_case_id IN (SELECT i.case_id FROM item AS i)
    GROUP BY c.overtime_case_id
  ), matched AS (
    -- The time of each end: its own correction, else the outer of the punch and the correction of the shift it joins, which
    -- may only give the shift's own time.
    SELECT i.*, o.in_at AS own_in, o.out_at AS own_out, o.in_case, o.out_case, f.in_at AS shift_in, f.out_at AS shift_out,
      CASE WHEN u.n = 0 OR u.first_min >= i.stay_end THEN NULL
        WHEN u.n = 1 AND u.first_min > i.stay_start AND u.first_min >= i.middle THEN NULL
        ELSE u.first_min END AS punch_in,
      CASE WHEN u.n = 0 OR u.last_min <= i.stay_start THEN NULL
        WHEN u.last_min >= i.stay_end THEN u.last_min
        WHEN u.n = 1 AND u.last_min < i.middle THEN NULL
        WHEN now() >= i.judged_at AND (y.synced_at < i.judged_at) IS NOT TRUE THEN u.last_min END AS punch_out,
      now() < i.ends_at AS is_ahead, now() < i.judged_at OR coalesce(y.synced_at < i.judged_at, false) AS is_open,
      y.has_account
    FROM phased AS i
    CROSS JOIN sync AS y
    LEFT JOIN own AS o ON o.overtime_case_id = i.case_id
    LEFT JOIN LATERAL (
      SELECT coalesce(
          (array_agg(k.in_at ORDER BY a.case_id DESC) FILTER (WHERE k.in_at IS NOT NULL
            AND k.break_start = i.break_start AND k.break_end = i.block_start))[1],
          (array_agg(c.in_at ORDER BY a.case_id DESC) FILTER (WHERE c.in_at IS NOT NULL AND i.is_first))[1]) AS in_at,
        coalesce(
          (array_agg(k.out_at ORDER BY a.case_id DESC) FILTER (WHERE k.out_at IS NOT NULL
            AND k.break_start = i.block_end AND k.break_end = i.break_end))[1],
          (array_agg(c.out_at ORDER BY a.case_id DESC) FILTER (WHERE c.out_at IS NOT NULL AND i.is_last))[1]) AS out_at
      FROM hr.punch_correction AS c
      JOIN hr.approval_case AS a ON a.case_id = c.case_id AND a.status = 'approved'
      LEFT JOIN hr.punch_correction_break AS k ON k.case_id = c.case_id
      WHERE c.employee_id = p_employee AND c.work_date = i.block_date
    ) AS f ON true
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, date_trunc('minute', min(r.punched_at)) AS first_min,
        date_trunc('minute', max(r.punched_at)) AS last_min
      FROM account AS a
      JOIN hr.raw_punch AS r ON r.punch_device_id = a.punch_device_id AND r.device_user_no = a.device_user_no
      WHERE r.punched_at >= i.opens_at AND r.punched_at < i.closes_at
    ) AS u
  ), timed AS (
    SELECT m.*, CASE WHEN m.needs_in THEN coalesce(m.own_in, least(m.shift_in, m.punch_in)) END AS in_at,
      CASE WHEN m.needs_out THEN coalesce(m.own_out, greatest(m.shift_out, m.punch_out)) END AS out_at
    FROM matched AS m
  ), stated AS (
    SELECT t.*, CASE WHEN t.is_ahead THEN 'upcoming'
        WHEN NOT p.attendance_required THEN 'counted'
        WHEN NOT t.has_account THEN 'no_account'
        WHEN t.is_open THEN 'pending'
        WHEN t.needs_in AND t.in_at IS NULL OR t.needs_out AND t.out_at IS NULL THEN 'missing'
        ELSE 'counted' END AS state,
      greatest(t.starts_at, t.in_at) AS from_at, least(t.ends_at, t.out_at) AS to_at
    FROM timed AS t CROSS JOIN person AS p
  ), measured AS (
    -- Time that has become part of a shift is work, not overtime.
    SELECT s.*, CASE WHEN s.state = 'counted' AND s.from_at < s.to_at THEN coalesce((
        SELECT sum(extract(epoch FROM upper(w) - lower(w)))::integer / 60
        FROM unnest(tstzmultirange(tstzrange(s.from_at, s.to_at)) - coalesce(
          (SELECT range_agg(x) FROM shift AS h CROSS JOIN LATERAL unnest(h.remaining) AS x), '{}'::tstzmultirange)) AS w
      ), 0) ELSE 0 END AS minutes
    FROM stated AS s
  )
  SELECT m.case_id, m.work_date, jsonb_build_object('state', m.state,
    'minutes', CASE WHEN m.minutes < 5 THEN 0 ELSE m.minutes END,
    'inAt', m.in_at, 'inCorrected', coalesce(m.in_at = coalesce(m.own_in, m.shift_in), false),
    'outAt', m.out_at, 'outCorrected', coalesce(m.out_at = coalesce(m.own_out, m.shift_out), false),
    -- Time spent beyond what was approved, from 5 minutes on, at the outer ends of the stretch only.
    'earlyMinutes', CASE WHEN m.state = 'counted' AND m.starts_at = m.stay_start
      AND m.in_at <= m.starts_at - interval '5 minutes' THEN extract(epoch FROM m.starts_at - m.in_at)::integer / 60
      ELSE 0 END,
    'lateMinutes', CASE WHEN m.state = 'counted' AND m.ends_at = m.stay_end
      AND m.out_at >= m.ends_at + interval '5 minutes' THEN extract(epoch FROM m.out_at - m.ends_at)::integer / 60
      ELSE 0 END,
    'apply', to_jsonb(CASE WHEN m.state IN ('counted', 'missing') THEN array_remove(ARRAY[
      CASE WHEN m.needs_in AND m.own_in IS NULL AND m.in_case IS NULL AND (m.in_at <= m.starts_at) IS NOT TRUE THEN 'in' END,
      CASE WHEN m.needs_out AND m.own_out IS NULL AND m.out_case IS NULL AND (m.out_at >= m.ends_at) IS NOT TRUE
        THEN 'out' END], NULL) ELSE '{}'::text[] END),
    'pending', jsonb_strip_nulls(jsonb_build_object('in', m.in_case::text, 'out', m.out_case::text)))
  FROM measured AS m
  WHERE m.work_date BETWEEN p_from AND p_to OR m.case_id = p_extra
  ORDER BY m.starts_at, m.case_id
$function$;

DO $permissions$
DECLARE
  principal name;
BEGIN
  REVOKE ALL ON FUNCTION hr.punched_breaks(integer, tstzmultirange, date, bigint) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.punched_breaks(integer, tstzmultirange, date, bigint) FROM %I', principal);
  END LOOP;
END;
$permissions$;

RESET ROLE;
