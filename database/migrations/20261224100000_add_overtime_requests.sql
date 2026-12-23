SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 加班: employees ask for overtime before or after it, their managers approve it, and the time that counts is worked out
-- from the punches each time it is read.
-- * New tables hr.overtime_request and hr.overtime_correction hang on the shared approval cases, whose types and
--   notification kinds gain 'overtime' and 'overtime_correction'.
-- * hr.overtime_results matches approved overtime with the punches; hr.attendance_shifts stays as it is.
-- No existing row is written.

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check CHECK (case_type IN
  ('punch_correction', 'profile_change', 'leave', 'shift_swap', 'leave_cancel', 'overtime', 'overtime_correction'));

ALTER TABLE hr.email_notification DROP CONSTRAINT email_notification_kind_check;
ALTER TABLE hr.email_notification ADD CONSTRAINT email_notification_kind_check CHECK (kind IN
  ('punch_correction', 'leave', 'shift_swap', 'profile_change', 'roster_approve', 'roster_send', 'leave_confirm',
   'swap_confirm', 'leave_cancel', 'leave_cancel_confirm', 'overtime', 'overtime_correction'));

CREATE TABLE hr.overtime_request (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  -- The day it counts for: the day it starts, or the day before when it follows a shift past midnight.
  work_date date NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  compensation text NOT NULL CHECK (compensation IN ('comp_leave', 'pay')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
  -- The day's shift and the totals of the day and the month when the case was sent.
  snapshot jsonb NOT NULL,
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '24 hours'),
  CHECK (date_bin('5 minutes', starts_at, TIMESTAMPTZ '2026-01-01 00:00:00+08') = starts_at
    AND date_bin('5 minutes', ends_at, TIMESTAMPTZ '2026-01-01 00:00:00+08') = ends_at),
  CHECK ((starts_at AT TIME ZONE 'Asia/Taipei')::date - work_date BETWEEN 0 AND 1)
);
CREATE INDEX ix_overtime_request_employee ON hr.overtime_request(employee_id, work_date);
ALTER TABLE hr.overtime_request ENABLE ROW LEVEL SECURITY;

CREATE TABLE hr.overtime_correction (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  overtime_case_id bigint NOT NULL REFERENCES hr.overtime_request(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  in_at timestamptz,
  out_at timestamptz,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
  -- What hr.overtime_results gave when the case was sent.
  snapshot jsonb NOT NULL,
  CHECK (in_at IS NOT NULL OR out_at IS NOT NULL),
  CHECK (in_at < out_at),
  CHECK (date_trunc('minute', in_at) = in_at AND date_trunc('minute', out_at) = out_at)
);
CREATE INDEX ix_overtime_correction_overtime ON hr.overtime_correction(overtime_case_id);
ALTER TABLE hr.overtime_correction ENABLE ROW LEVEL SECURITY;

-- The day overtime counts for. It follows the shift of the day before when that shift ends less than 3 hours away and is
-- nearer than the shift of the day itself. Approved leave is no part of a shift.
CREATE FUNCTION hr.overtime_work_date(p_employee integer, p_starts timestamptz, p_ends timestamptz)
RETURNS date LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  WITH day AS (
    SELECT (p_starts AT TIME ZONE 'Asia/Taipei')::date AS on_date
  ), roster AS (
    SELECT DISTINCT ON (d.work_date) d AS roster_row, d.work_date, d.day_kind
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    CROSS JOIN day
    WHERE d.employee_id = p_employee AND v.status = 'effective' AND d.work_date IN (day.on_date - 1, day.on_date)
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ), shift AS (
    SELECT r.work_date, range_agg(tstzrange(s.starts_at, s.ends_at)) - coalesce((
        SELECT range_agg(hr.leave_taken(l, r.work_date))
        FROM hr.leave_request AS l
        JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
        WHERE l.employee_id = p_employee), '{}'::tstzmultirange) AS worked
    FROM roster AS r
    CROSS JOIN LATERAL hr.roster_day_segments(r.roster_row) AS s
    WHERE r.day_kind = 'work'
    GROUP BY r.work_date
  ), near AS (
    SELECT s.work_date, min(greatest(lower(w) - p_ends, p_starts - upper(w), interval '0')) AS gap
    FROM shift AS s CROSS JOIN LATERAL unnest(s.worked) AS w
    GROUP BY s.work_date
  )
  SELECT CASE WHEN b.gap < interval '3 hours' AND (n.gap IS NULL OR b.gap < n.gap) THEN day.on_date - 1
    ELSE day.on_date END
  FROM day
  LEFT JOIN near AS b ON b.work_date = day.on_date - 1
  LEFT JOIN near AS n ON n.work_date = day.on_date
$function$;

-- What approved overtime of the work dates p_from to p_to comes to, and that of the case p_extra whatever its status, as
-- if it were approved.
CREATE FUNCTION hr.overtime_results(p_employee integer, p_from date, p_to date, p_extra bigint)
RETURNS TABLE(case_id bigint, work_date date, result jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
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
    FROM shift AS s CROSS JOIN LATERAL hr.shift_breaks(s.worked, s.work_date) AS k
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
    -- The time of each end: its own correction, then that of the shift it joins, then the punch.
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
    SELECT m.*, CASE WHEN m.needs_in THEN coalesce(m.own_in, m.shift_in, m.punch_in) END AS in_at,
      CASE WHEN m.needs_out THEN coalesce(m.own_out, m.shift_out, m.punch_out) END AS out_at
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
    'inAt', m.in_at, 'inCorrected', m.in_at IS NOT NULL AND coalesce(m.own_in, m.shift_in) IS NOT NULL,
    'outAt', m.out_at, 'outCorrected', m.out_at IS NOT NULL AND coalesce(m.own_out, m.shift_out) IS NOT NULL,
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
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.overtime_request', 'TABLE hr.overtime_correction',
    'FUNCTION hr.overtime_work_date(integer, timestamptz, timestamptz)',
    'FUNCTION hr.overtime_results(integer, date, date, bigint)'
  ] LOOP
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
