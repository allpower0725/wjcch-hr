SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 加班: employees ask for overtime before or after it, their managers approve it, and the time that counts is worked out
-- from the punches each time it is read.
-- * New tables hr.overtime_request and hr.overtime_correction hang on the shared approval cases, whose types and
--   notification kinds gain 'overtime' and 'overtime_correction'.
-- * hr.overtime_results matches approved overtime with the punches, and hr.attendance_shifts gives a shift the punches
--   and the time to clock out of the approved overtime that joins it. Shifts without such overtime are judged as before.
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

-- 加班 is asked for here from this day on; overtime before it stays in the hospital's own records.
CREATE FUNCTION hr.overtime_start_date() RETURNS date LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT DATE '2026-12-23'
$function$;

-- The work of a day and the overtime of its month with p_minutes more, against 12 and 46 hours. Overtime that has been
-- matched counts as matched; what is being approved, or cannot be matched yet, counts as asked for.
CREATE FUNCTION hr.overtime_usage(p_employee integer, p_work_date date, p_minutes integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  WITH month AS (
    SELECT date_trunc('month', p_work_date)::date AS first_day,
      (date_trunc('month', p_work_date) + interval '1 month')::date - 1 AS last_day
  ), item AS (
    SELECT o.work_date, CASE WHEN r.result->>'state' IN ('counted', 'missing') THEN (r.result->>'minutes')::integer
      ELSE extract(epoch FROM o.ends_at - o.starts_at)::integer / 60 END AS minutes
    FROM month AS m
    JOIN hr.overtime_request AS o ON o.employee_id = p_employee AND o.work_date BETWEEN m.first_day AND m.last_day
    JOIN hr.approval_case AS a ON a.case_id = o.case_id AND a.status IN ('submitted', 'approved')
    LEFT JOIN hr.overtime_results(p_employee, (SELECT first_day FROM month), (SELECT last_day FROM month), NULL) AS r
      ON r.case_id = o.case_id
  ), shift AS (
    SELECT coalesce(sum(extract(epoch FROM upper(w) - lower(w)))::integer / 60, 0) AS minutes
    FROM (
      SELECT range_agg(tstzrange((s->>'start')::timestamptz, (s->>'end')::timestamptz)) - coalesce((
          SELECT range_agg(hr.leave_taken(l, p_work_date))
          FROM hr.leave_request AS l
          JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status = 'approved'
          WHERE l.employee_id = p_employee), '{}'::tstzmultirange) AS worked
      FROM jsonb_array_elements(hr.roster_effective_day(p_employee, p_work_date)->'segments') AS s
    ) AS g
    CROSS JOIN LATERAL unnest(g.worked) AS w
  ), total AS (
    SELECT s.minutes AS shift_minutes, p_minutes + s.minutes
        + coalesce((SELECT sum(i.minutes) FROM item AS i WHERE i.work_date = p_work_date), 0)::integer AS day_minutes,
      p_minutes + coalesce((SELECT sum(i.minutes) FROM item AS i), 0)::integer AS month_minutes
    FROM shift AS s
  )
  SELECT jsonb_build_object('shiftMinutes', t.shift_minutes, 'dayMinutes', t.day_minutes, 'monthMinutes', t.month_minutes,
    'dayLimit', 720, 'monthLimit', 2760, 'overDay', t.day_minutes > 720, 'overMonth', t.month_minutes > 2760)
  FROM total AS t
$function$;

-- What overtime of [p_starts, p_ends) comes to and why it cannot be sent, if it cannot. p_previous is the returned case
-- it is sent again for.
CREATE FUNCTION hr.overtime_quote(p_employee integer, p_starts timestamptz, p_ends timestamptz, p_previous bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
DECLARE
  origin constant timestamptz := TIMESTAMPTZ '2026-01-01 00:00:00+08';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  begins date := (p_starts AT TIME ZONE 'Asia/Taipei')::date;
  late boolean := p_starts <= statement_timestamp();
  v_minutes integer := extract(epoch FROM p_ends - p_starts)::integer / 60;
  v_day date;
  v_usage jsonb;
  v_before date;
  v_problem text;
BEGIN
  v_problem := CASE
    WHEN date_bin('5 minutes', p_starts, origin) <> p_starts OR date_bin('5 minutes', p_ends, origin) <> p_ends
      THEN '加班時間以 5 分鐘為一格。'
    WHEN p_ends <= p_starts THEN '結束時間要晚於開始時間。'
    WHEN p_ends > p_starts + interval '24 hours' THEN '一件加班最多 24 小時。' END;
  IF v_problem IS NOT NULL THEN
    RETURN jsonb_build_object('workDate', NULL, 'minutes', greatest(v_minutes, 0), 'late', late, 'usage', NULL,
      'problem', v_problem);
  END IF;

  v_day := hr.overtime_work_date(p_employee, p_starts, p_ends);
  v_usage := hr.overtime_usage(p_employee, v_day, v_minutes);
  IF p_previous IS NOT NULL THEN
    SELECT (o.starts_at AT TIME ZONE 'Asia/Taipei')::date INTO v_before
    FROM hr.overtime_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
    WHERE o.case_id = p_previous AND o.employee_id = p_employee AND a.status = 'returned'
      AND a.closed_at >= statement_timestamp() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = p_previous);
  END IF;
  v_problem := CASE
    WHEN p_previous IS NOT NULL AND v_before IS NULL THEN '找不到可重新送出的退回案件。'
    WHEN v_before <> begins THEN '重新送出時不能更改加班日期。'
    WHEN begins < hr.overtime_start_date()
      THEN to_char(hr.overtime_start_date(), '"加班申請自 "FMMM" 月 "FMDD" 日起使用，之前的加班請依原方式登記。"')
    WHEN p_previous IS NULL AND begins < today - 7 THEN '只能補申請 7 天內的加班。'
    WHEN hr.roster_effective_day(p_employee, v_day) IS NULL
      THEN to_char(v_day, 'FMMM" 月班表尚未生效，不能申請加班。"')
    WHEN hr.long_leaves(ARRAY[p_employee], v_day, v_day, false) <> '[]'::jsonb THEN '長假期間不能申請加班。'
    WHEN p_ends > statement_timestamp()
      AND NOT (SELECT e.attendance_required FROM hr.employee AS e WHERE e.employee_id = p_employee)
      THEN '免打卡人員請在加班結束後申請。'
    WHEN EXISTS (
      SELECT 1 FROM generate_series(begins - 1, begins + 1, interval '1 day') AS g(day)
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_effective_day(p_employee, g.day::date)->'segments') AS s
      WHERE (s->>'start')::timestamptz < p_ends AND (s->>'end')::timestamptz > p_starts) THEN '加班時間與班次重疊。'
    WHEN EXISTS (
      SELECT 1 FROM hr.overtime_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
      WHERE o.employee_id = p_employee AND a.status IN ('submitted', 'approved')
        AND o.work_date BETWEEN v_day - 2 AND v_day + 2 AND o.starts_at < p_ends AND o.ends_at > p_starts)
      THEN '加班時間與另一件加班重疊。'
    WHEN NOT late AND (v_usage->>'overDay')::boolean THEN '超過單日 12 小時上限，不能事前申請。'
    WHEN NOT late AND (v_usage->>'overMonth')::boolean THEN '超過每月 46 小時上限，不能事前申請。' END;
  RETURN jsonb_build_object('workDate', v_day, 'minutes', v_minutes, 'late', late, 'usage', v_usage, 'problem', v_problem);
END;
$function$;

-- One case on the approval list. The limits go by today's totals while it is being approved, and by those it was sent
-- with afterwards.
CREATE FUNCTION hr.overtime_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'workDate', o.work_date, 'startsAt', o.starts_at, 'endsAt', o.ends_at,
    'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60, 'compensation', o.compensation,
    'late', coalesce(o.snapshot->'late', 'false'::jsonb), 'overDay', coalesce(u.usage->'overDay', 'false'::jsonb),
    'overMonth', coalesce(u.usage->'overMonth', 'false'::jsonb),
    'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.overtime_request AS o ON o.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN a.status = 'submitted' THEN hr.overtime_usage(o.employee_id, o.work_date, 0)
      ELSE o.snapshot->'usage' END AS usage
  ) AS u
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$function$;

CREATE FUNCTION hr.overtime_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT v.body || jsonb_build_object(
    'canResubmit', (v.body->>'canResubmit')::boolean
      AND (v.body->>'closedAt')::timestamptz >= statement_timestamp() - interval '30 days'
      AND (o.starts_at AT TIME ZONE 'Asia/Taipei')::date >= hr.overtime_start_date(),
    'overtime', jsonb_build_object('workDate', o.work_date, 'shift', d.shift, 'startsAt', o.starts_at, 'endsAt', o.ends_at,
      'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60, 'compensation', o.compensation,
      'reason', o.reason, 'late', coalesce(o.snapshot->'late', 'false'::jsonb),
      'usage', CASE WHEN g.open THEN hr.overtime_usage(o.employee_id, o.work_date, 0) END,
      'monthScheduledMinutes', (h.hours->>'workMinutes')::integer - (h.hours->>'leaveMinutes')::integer,
      -- The punches from 2 hours before the day's shift or the overtime to 4 hours after them.
      'punches', coalesce((
        SELECT jsonb_agg(jsonb_build_object('at', r.punched_at) ORDER BY r.punched_at, r.raw_punch_id)
        FROM hr.employee_device_mapping AS m
        JOIN hr.raw_punch AS r ON r.punch_device_id = m.punch_device_id AND r.device_user_no = m.device_user_no
        WHERE m.employee_id = o.employee_id
          AND r.punched_at >= least(o.starts_at, (d.shift->'segments'->0->>'start')::timestamptz) - interval '2 hours'
          AND r.punched_at < greatest(o.ends_at, (d.shift->'segments'->-1->>'end')::timestamptz) + interval '4 hours'
      ), '[]'::jsonb),
      'result', CASE WHEN g.open AND o.ends_at <= statement_timestamp() THEN (
        SELECT r.result FROM hr.overtime_results(o.employee_id, o.work_date, o.work_date, o.case_id) AS r
        WHERE r.case_id = o.case_id) END))
  FROM hr.overtime_request AS o
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, o.case_id) AS body) AS v
  CROSS JOIN LATERAL (SELECT v.body->>'status' IN ('submitted', 'approved') AS open) AS g
  CROSS JOIN LATERAL (
    SELECT coalesce((
      SELECT jsonb_build_object('kind', x.day->'kind', 'name', x.day->'name', 'segments', x.day->'segments')
      FROM (SELECT hr.roster_effective_day(o.employee_id, o.work_date) AS day) AS x WHERE x.day IS NOT NULL
    ), o.snapshot->'shift') AS shift
  ) AS d
  CROSS JOIN LATERAL (
    SELECT hr.employee_month_minutes(o.employee_id, date_trunc('month', o.work_date)::date, NULL) AS hours
  ) AS h
  WHERE o.case_id = p_case AND v.body IS NOT NULL
$function$;

CREATE FUNCTION hr.overtime_request_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  first_month date := (this_month - interval '12 months')::date;
  last_month date := (this_month + interval '1 month')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  v_month date;
  v_starts timestamptz;
  v_ends timestamptz;
  v_reason text;
  v_previous bigint;
  v_quote jsonb;
  v_case bigint;
  v_body jsonb;
  v_route record;
BEGIN
  IF operation = 'overtimes' THEN
    IF coalesce(p_request->>'month', '') !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422, '請檢查加班月份。');
    END IF;
    v_month := (p_request->>'month' || '-01')::date;
    IF v_month NOT BETWEEN first_month AND last_month THEN
      RETURN hr.roster_approval_error(422, '只能查看近一年到下個月的加班。');
    END IF;
    RETURN (
      WITH item AS (
        SELECT a.case_id, a.status, a.submitted_at, a.block_reason, o.work_date, o.starts_at, o.ends_at, o.compensation,
          o.snapshot, r.result
        FROM hr.overtime_request AS o
        JOIN hr.approval_case AS a ON a.case_id = o.case_id
        LEFT JOIN hr.overtime_results(p_actor, v_month, (v_month + interval '1 month')::date - 1, NULL) AS r
          ON r.case_id = o.case_id
        WHERE o.employee_id = p_actor AND o.work_date BETWEEN v_month AND (v_month + interval '1 month')::date - 1
      ), total AS (
        SELECT coalesce(sum((i.result->>'minutes')::integer), 0) AS counted,
          coalesce(sum((i.result->>'minutes')::integer) FILTER (WHERE i.compensation = 'comp_leave'), 0) AS comp,
          coalesce(sum((i.result->>'minutes')::integer) FILTER (WHERE i.compensation = 'pay'), 0) AS pay
        FROM item AS i
      )
      SELECT jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'today', today,
        'startDate', hr.overtime_start_date(), 'firstMonth', to_char(first_month, 'YYYY-MM'),
        'lastMonth', to_char(last_month, 'YYYY-MM'),
        'hasAccount', EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = p_actor),
        'exempt', NOT e.attendance_required,
        'summary', jsonb_build_object('countedMinutes', t.counted, 'compMinutes', t.comp, 'payMinutes', t.pay,
          'limitMinutes', u.usage->'monthMinutes', 'monthLimit', u.usage->'monthLimit'),
        -- The days overtime can be asked for: those with an effective roster from seven days ago to the end of next month,
        -- and only up to today for someone who does not punch.
        'days', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'kind', x.day->'kind', 'name', x.day->'name',
            'segments', x.day->'segments') ORDER BY g.day)
          FROM generate_series(greatest(today - 7, hr.overtime_start_date())::timestamp,
            CASE WHEN e.attendance_required THEN last_month + interval '1 month' - interval '1 day' ELSE today::timestamp END,
            interval '1 day') AS g(day)
          CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS x
          WHERE x.day IS NOT NULL
        ), '[]'::jsonb),
        'applications', coalesce((
          SELECT jsonb_agg(jsonb_build_object('caseId', i.case_id::text, 'workDate', i.work_date, 'startsAt', i.starts_at,
            'endsAt', i.ends_at, 'minutes', extract(epoch FROM i.ends_at - i.starts_at)::integer / 60,
            'compensation', i.compensation, 'status', i.status, 'assignee', (
              SELECT n.name FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
              WHERE i.status = 'submitted' AND s.case_id = i.case_id AND s.action = 'approve' AND s.status = 'waiting'
              ORDER BY s.position LIMIT 1),
            'late', coalesce(i.snapshot->'late', 'false'::jsonb), 'submittedAt', i.submitted_at,
            'blockReason', i.block_reason, 'result', i.result) ORDER BY i.starts_at DESC, i.case_id DESC)
          FROM item AS i
        ), '[]'::jsonb))
      FROM hr.employee AS e
      CROSS JOIN total AS t
      CROSS JOIN LATERAL (SELECT hr.overtime_usage(p_actor, v_month, 0) AS usage) AS u
      WHERE e.employee_id = p_actor
    );
  END IF;

  IF operation = 'overtimeRoute' THEN
    SELECT * INTO v_route FROM hr.approval_personal_route(p_actor, 'overtime');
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

  IF operation IN ('overtimeQuote', 'overtimeSubmit') THEN
    IF coalesce(p_request->>'startsAt', '') !~ stamp OR coalesce(p_request->>'endsAt', '') !~ stamp THEN
      RETURN hr.roster_approval_error(422, '請檢查加班時間。');
    END IF;
    v_starts := (p_request->>'startsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    v_ends := (p_request->>'endsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
    IF p_request->>'previousCaseId' IS NOT NULL THEN
      IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request->>'previousCaseId')::bigint;
    END IF;
    IF operation = 'overtimeQuote' THEN
      RETURN hr.overtime_quote(p_actor, v_starts, v_ends, v_previous);
    END IF;

    IF p_request->>'compensation' IS NULL OR p_request->>'compensation' NOT IN ('comp_leave', 'pay') THEN
      RETURN hr.roster_approval_error(422, '請選擇補休或加班費。');
    END IF;
    v_reason := btrim(p_request->>'reason', blank);
    IF coalesce(char_length(v_reason), 0) NOT BETWEEN 1 AND 200 THEN
      RETURN hr.roster_approval_error(422, '請填寫加班原因，最多 200 字。');
    END IF;
    -- One employee's overtime is sent one at a time, so the same time cannot be asked for twice at once.
    PERFORM pg_advisory_xact_lock(7101, p_actor);
    v_quote := hr.overtime_quote(p_actor, v_starts, v_ends, v_previous);
    IF v_quote->>'problem' IS NOT NULL THEN RETURN hr.roster_approval_error(422, v_quote->>'problem'); END IF;
    BEGIN
      v_case := hr.approval_case_open(p_actor, 'overtime', v_previous, p_switch);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.overtime_request(case_id, employee_id, work_date, starts_at, ends_at, compensation, reason, snapshot)
    SELECT v_case, p_actor, (v_quote->>'workDate')::date, v_starts, v_ends, p_request->>'compensation', v_reason,
      jsonb_build_object('shift', jsonb_build_object('kind', x.day->'kind', 'name', x.day->'name',
        'segments', x.day->'segments'), 'usage', v_quote->'usage', 'late', v_quote->'late')
    FROM (SELECT hr.roster_effective_day(p_actor, (v_quote->>'workDate')::date) AS day) AS x;
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('overtimeWithdraw', 'overtimeCase') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查加班申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'overtimeWithdraw' THEN
      IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type = 'overtime') THEN
        RETURN hr.roster_approval_error(404, '找不到這件加班申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    v_body := hr.overtime_detail(p_actor, v_case);
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件加班申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查加班操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '加班資料格式有誤。');
END;
$function$;

CREATE FUNCTION hr.my_overtime_requests(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.overtime_request_request(viewer, p_request, NULL);
END;
$function$;

-- One 補打卡 of overtime on the approval list.
CREATE FUNCTION hr.overtime_correction_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'date', o.work_date, 'overtime', jsonb_build_object('startsAt', o.starts_at, 'endsAt', o.ends_at),
    'inAt', c.in_at, 'outAt', c.out_at, 'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.overtime_correction AS c ON c.case_id = a.case_id
  JOIN hr.overtime_request AS o ON o.case_id = c.overtime_case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$function$;

CREATE FUNCTION hr.overtime_correction_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT v.body || jsonb_build_object('correction', jsonb_build_object('date', o.work_date,
    'overtime', jsonb_build_object('caseId', o.case_id::text, 'startsAt', o.starts_at, 'endsAt', o.ends_at,
      'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60),
    -- What the overtime came to when the case was sent, and the punches of the day as hr.overtime_detail lists them.
    'result', c.snapshot,
    'punches', coalesce((
      SELECT jsonb_agg(jsonb_build_object('at', r.punched_at) ORDER BY r.punched_at, r.raw_punch_id)
      FROM hr.employee_device_mapping AS m
      JOIN hr.raw_punch AS r ON r.punch_device_id = m.punch_device_id AND r.device_user_no = m.device_user_no
      WHERE m.employee_id = o.employee_id
        AND r.punched_at >= least(o.starts_at, (d.day->'segments'->0->>'start')::timestamptz) - interval '2 hours'
        AND r.punched_at < greatest(o.ends_at, (d.day->'segments'->-1->>'end')::timestamptz) + interval '4 hours'
    ), '[]'::jsonb),
    'inAt', c.in_at, 'outAt', c.out_at, 'reason', c.reason))
  FROM hr.overtime_correction AS c
  JOIN hr.overtime_request AS o ON o.case_id = c.overtime_case_id
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, c.case_id) AS body) AS v
  CROSS JOIN LATERAL (SELECT hr.roster_effective_day(o.employee_id, o.work_date) AS day) AS d
  WHERE c.case_id = p_case AND v.body IS NOT NULL
$function$;

-- Sends a 補打卡 for one or both ends of approved overtime that has been matched. It changes what the overtime comes to
-- and leaves the shift as it was judged.
CREATE FUNCTION hr.overtime_correction_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  v_overtime record;
  v_in timestamptz;
  v_out timestamptz;
  v_note text;
  v_previous bigint;
  v_result jsonb;
  v_end text;
  v_case bigint;
BEGIN
  IF coalesce(p_request->>'overtimeCaseId', '') ~ '^\d{1,18}$' THEN
    SELECT o.case_id, o.work_date, o.starts_at, o.ends_at, a.status INTO v_overtime
    FROM hr.overtime_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
    WHERE o.case_id = (p_request->>'overtimeCaseId')::bigint AND o.employee_id = p_actor;
  END IF;
  IF v_overtime IS NULL THEN RETURN hr.roster_approval_error(404, '找不到這件加班申請。'); END IF;
  IF p_request->>'inAt' !~ stamp OR p_request->>'outAt' !~ stamp THEN
    RETURN hr.roster_approval_error(422, '請檢查補打卡時間。');
  END IF;
  v_in := (p_request->>'inAt')::timestamp AT TIME ZONE 'Asia/Taipei';
  v_out := (p_request->>'outAt')::timestamp AT TIME ZONE 'Asia/Taipei';
  IF v_in IS NULL AND v_out IS NULL THEN
    RETURN hr.roster_approval_error(422, '請選擇要補打卡的上班或下班。');
  END IF;
  v_note := btrim(p_request->>'reason', ' ' || chr(9) || chr(10) || chr(13) || chr(12288));
  IF coalesce(char_length(v_note), 0) NOT BETWEEN 1 AND 200 THEN
    RETURN hr.roster_approval_error(422, '請填寫原因，最多 200 字。');
  END IF;
  IF v_overtime.work_date < (this_month - interval '1 month')::date
    OR v_overtime.work_date >= (this_month + interval '1 month')::date THEN
    RETURN hr.roster_approval_error(422, '只能申請本月與上個月的補打卡。');
  END IF;
  IF v_overtime.status <> 'approved' THEN RETURN hr.roster_approval_error(422, '加班核准後才能補打卡。'); END IF;
  IF p_request->>'previousCaseId' IS NOT NULL THEN
    IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    v_previous := (p_request->>'previousCaseId')::bigint;
  END IF;

  -- One employee's corrections are sent one at a time, so the same end cannot be asked for twice at once.
  PERFORM pg_advisory_xact_lock(7101, p_actor);
  IF v_previous IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM hr.approval_case AS a JOIN hr.overtime_correction AS c ON c.case_id = a.case_id
    WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.status = 'returned'
      AND c.overtime_case_id = v_overtime.case_id
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
  ) THEN
    RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
  END IF;
  SELECT r.result INTO v_result
  FROM hr.overtime_results(p_actor, v_overtime.work_date, v_overtime.work_date, NULL) AS r
  WHERE r.case_id = v_overtime.case_id;
  IF v_result->>'state' = 'no_account' THEN
    RETURN hr.roster_approval_error(422, '未設定打卡帳號，無法認列加班。');
  END IF;
  IF v_result->>'state' IN ('upcoming', 'pending') THEN
    RETURN hr.roster_approval_error(422, '加班完成打卡比對後才能補打卡。');
  END IF;
  FOREACH v_end IN ARRAY array_remove(ARRAY[CASE WHEN v_in IS NOT NULL THEN 'in' END,
    CASE WHEN v_out IS NOT NULL THEN 'out' END], NULL) LOOP
    IF v_result->'pending' ? v_end THEN RETURN hr.roster_approval_error(409, '這一端已有簽核中的申請。'); END IF;
    IF EXISTS (
      SELECT 1 FROM hr.overtime_correction AS c JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE c.overtime_case_id = v_overtime.case_id AND a.status = 'approved'
        AND CASE v_end WHEN 'in' THEN c.in_at ELSE c.out_at END IS NOT NULL
    ) THEN
      RETURN hr.roster_approval_error(422, '這一端已核准補打卡，不能再申請。');
    END IF;
    IF NOT v_result->'apply' ? v_end THEN
      RETURN hr.roster_approval_error(422, '這一端沒有需要補打卡的問題。');
    END IF;
  END LOOP;

  IF v_in < v_overtime.starts_at - interval '2 hours' OR v_in >= v_overtime.ends_at THEN
    RETURN hr.roster_approval_error(422, '上班時間要在加班開始前 2 小時到加班結束之間。');
  END IF;
  IF v_out <= v_overtime.starts_at OR v_out > v_overtime.ends_at + interval '4 hours' THEN
    RETURN hr.roster_approval_error(422, '下班時間要在加班開始後到加班結束後 4 小時之間。');
  END IF;
  IF v_in >= v_out THEN RETURN hr.roster_approval_error(422, '上班時間要早於下班時間。'); END IF;
  IF greatest(v_in, v_out) > statement_timestamp() THEN
    RETURN hr.roster_approval_error(422, '補打卡時間不能晚於現在。');
  END IF;

  BEGIN
    v_case := hr.approval_case_open(p_actor, 'overtime_correction', v_previous, p_switch);
  EXCEPTION WHEN SQLSTATE 'P7101' THEN
    RETURN hr.roster_approval_error(422, SQLERRM);
  END;
  INSERT INTO hr.overtime_correction(case_id, overtime_case_id, employee_id, in_at, out_at, reason, snapshot)
  VALUES (v_case, v_overtime.case_id, p_actor, v_in, v_out, v_note, v_result);
  RETURN jsonb_build_object('caseId', v_case::text);
END;
$function$;

-- Replaced functions: as they were, with overtime added.

-- 補打卡 of overtime is asked for, listed and followed beside that of shifts.
CREATE OR REPLACE FUNCTION hr.punch_correction_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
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
        ), '[]'::jsonb),
        'overtime', coalesce((
          SELECT jsonb_agg(jsonb_build_object('caseId', r.case_id::text, 'date', r.work_date, 'startsAt', o.starts_at,
            'endsAt', o.ends_at, 'result', r.result) ORDER BY o.starts_at, r.case_id)
          FROM hr.overtime_results(p_actor, v_month, (v_month + interval '1 month')::date - 1, NULL) AS r
          JOIN hr.overtime_request AS o ON o.case_id = r.case_id
          WHERE jsonb_array_length(r.result->'apply') > 0 OR r.result->'pending' <> '{}'::jsonb
        ), '[]'::jsonb),
        'overtimeApplications', coalesce((
          SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text, 'overtimeCaseId', o.case_id::text,
            'date', o.work_date, 'startsAt', o.starts_at, 'endsAt', o.ends_at, 'status', a.status,
            'assignee', (
              SELECT n.name FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
              WHERE a.status = 'submitted' AND s.case_id = a.case_id AND s.action = 'approve' AND s.status = 'waiting'
              ORDER BY s.position LIMIT 1),
            'inAt', c.in_at, 'outAt', c.out_at, 'submittedAt', a.submitted_at, 'blockReason', a.block_reason)
            ORDER BY a.submitted_at DESC, a.case_id DESC)
          FROM hr.overtime_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          JOIN hr.overtime_request AS o ON o.case_id = c.overtime_case_id
          WHERE c.employee_id = p_actor AND o.work_date BETWEEN v_month AND (v_month + interval '1 month')::date - 1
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

  IF operation = 'correctionSubmit' AND p_request ? 'overtimeCaseId' THEN
    RETURN hr.overtime_correction_request(p_actor, p_request, p_switch);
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
        WHERE a.case_id = v_case AND a.employee_id = p_actor
          AND a.case_type IN ('punch_correction', 'overtime_correction')) THEN
        RETURN hr.roster_approval_error(404, '找不到這件補打卡申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    v_body := coalesce(hr.punch_correction_detail(p_actor, v_case), hr.overtime_correction_detail(p_actor, v_case));
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件補打卡申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查補打卡操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '補打卡資料格式有誤。');
END;
$function$;

-- Overtime has its own list; 補打卡 of overtime is listed with that of shifts.
CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
  v_type text;
  v_kinds text[];
  v_changes jsonb;
  outcome jsonb;
  problem jsonb;
BEGIN
  IF operation = 'approvalInbox' THEN
    v_type := p_request->>'type';
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change', 'leave', 'overtime') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    v_kinds := CASE v_type WHEN 'leave' THEN ARRAY['leave', 'shift_swap', 'leave_cancel']
      WHEN 'punch_correction' THEN ARRAY['punch_correction', 'overtime_correction'] ELSE ARRAY[v_type] END;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) WHEN 'overtime' THEN hr.overtime_card(a.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action IN ('approve', 'confirm') AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) WHEN 'overtime' THEN hr.overtime_card(a.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE r.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(r.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(r.case_id) WHEN 'overtime' THEN hr.overtime_card(r.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(r.case_id)
          ELSE hr.profile_change_card(r.case_id) END ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, a.case_type, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = ANY(v_kinds)
          GROUP BY ev.case_id, a.case_type
        ) AS r
      ), '[]'::jsonb));
  END IF;

  IF operation IN ('approvalCase', 'approvalReview') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    IF operation = 'approvalCase' THEN
      IF v_type = 'leave' THEN
        RETURN coalesce(hr.leave_request_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件請假申請。'));
      END IF;
      IF v_type = 'shift_swap' THEN
        RETURN coalesce(hr.shift_swap_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件調班申請。'));
      END IF;
      IF v_type = 'leave_cancel' THEN
        RETURN coalesce(hr.leave_cancel_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件銷假申請。'));
      END IF;
      IF v_type = 'profile_change' THEN
        RETURN coalesce(hr.profile_change_detail(p_actor, v_case),
          hr.roster_approval_error(404, '找不到這件個人資料申請。'));
      END IF;
      IF v_type = 'overtime' THEN
        RETURN coalesce(hr.overtime_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件加班申請。'));
      END IF;
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.overtime_correction_detail(p_actor, v_case),
        hr.roster_approval_error(404, '找不到這件補打卡申請。'));
    END IF;
    IF v_type IS NULL THEN
      RETURN hr.roster_approval_error(404, '找不到這件補打卡申請。');
    END IF;
    IF p_request->>'decision' IS NULL OR p_request->>'decision' NOT IN ('approve', 'return', 'reject') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核動作。');
    END IF;
    IF jsonb_typeof(p_request->'position') IS DISTINCT FROM 'number' OR p_request->>'position' !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核關卡。');
    END IF;
    IF p_request->>'hospitalAction' IS NOT NULL AND p_request->>'hospitalAction' NOT IN ('approve', 'notify') THEN
      RETURN hr.roster_approval_error(400, '請檢查院級動作。');
    END IF;
    IF v_type IN ('leave', 'shift_swap', 'leave_cancel') THEN
      -- The approval that makes the case effective also makes its roster changes (a 調班, or the 代班人 taking the
      -- shift), and a 銷假 changes its leave. 特休 is checked against the balance again: an opening balance lowered after the request was sent must
      -- not leave a negative balance. Either problem undoes the approval and the case stays open.
      BEGIN
        outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
          p_request->>'reason', p_request->>'hospitalAction', p_switch);
        IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
          RETURN outcome;
        END IF;
        IF v_type = 'leave_cancel' THEN
          PERFORM hr.leave_cancel_apply(v_case, p_actor);
          RETURN outcome;
        END IF;
        v_changes := hr.roster_case_changes(v_case);
        IF jsonb_array_length(v_changes) > 0 THEN
          PERFORM hr.roster_case_apply(v_case, p_actor, v_changes);
        END IF;
        IF EXISTS (
          SELECT 1 FROM hr.leave_request AS l
          WHERE l.case_id = v_case AND l.leave_type = 'annual'
            AND coalesce((hr.annual_leave_balance(l.employee_id)->>'balanceMinutes')::integer, -1) < 0
        ) THEN
          RAISE EXCEPTION USING ERRCODE = 'P7103', MESSAGE = '特休餘額不足，請退回申請人。';
        END IF;
        RETURN outcome;
      EXCEPTION WHEN SQLSTATE 'P7103' OR SQLSTATE 'P7104' THEN
        RETURN hr.roster_approval_error(409, SQLERRM);
      END;
    END IF;
    IF v_type IN ('punch_correction', 'overtime', 'overtime_correction') THEN
      RETURN hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
    END IF;
    BEGIN
      outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
      IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
        RETURN outcome;
      END IF;
      problem := hr.profile_change_apply(v_case);
      IF problem IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = problem->>'error';
      END IF;
      RETURN outcome;
    EXCEPTION WHEN SQLSTATE 'P7102' THEN
      RETURN hr.roster_approval_error(409, SQLERRM);
    END;
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查簽核操作。');
END;
$function$;

-- A shift with approved overtime less than 3 hours away takes the punches from 2 hours before to 4 hours after the two
-- together, so clocking out after the overtime does not leave the shift without a clock-out.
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

-- 打卡紀錄 lists the overtime of the month and what it comes to, without its reason.
CREATE OR REPLACE FUNCTION hr.attendance_month(p_employee integer, p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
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
    'lastMonth', to_char(last_month, 'YYYY-MM'),
    -- Approved 長假 in the month, for the days it covers without a shift.
    'longLeaves', hr.long_leaves(ARRAY[p_employee], p_month, (p_month + interval '1 month')::date - 1, true),
    'overtimeFrom', hr.overtime_start_date(),
    -- The overtime of the month that is approved or being approved.
    'overtime', coalesce((
      SELECT jsonb_agg(jsonb_build_object('caseId', o.case_id::text, 'date', o.work_date, 'startsAt', o.starts_at,
        'endsAt', o.ends_at, 'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60,
        'compensation', o.compensation, 'status', a.status, 'result', r.result) ORDER BY o.starts_at, o.case_id)
      FROM hr.overtime_request AS o
      JOIN hr.approval_case AS a ON a.case_id = o.case_id AND a.status IN ('submitted', 'approved')
      LEFT JOIN hr.overtime_results(p_employee, p_month, (p_month + interval '1 month')::date - 1, NULL) AS r
        ON r.case_id = o.case_id
      WHERE o.employee_id = p_employee AND o.work_date BETWEEN p_month AND (p_month + interval '1 month')::date - 1
    ), '[]'::jsonb)
  ) || hr.attendance_shifts(p_employee, p_month, (p_month + interval '1 month')::date - 1);
END;
$function$;

-- 首頁 counts returned overtime, and approved overtime without a punch among the 補打卡.
CREATE OR REPLACE FUNCTION hr.home_attention_items(p_personal integer, p_own integer, p_due_day integer, p_card text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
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
      -- Among them by date, each approved overtime with an end without a punch, the correction returned for it, or both.
      result := result || jsonb_build_object('corrections', (
        WITH missing AS (
          SELECT r.case_id, g.ends
          FROM hr.overtime_results(p_personal, last_month, next_month - 1, NULL) AS r
          CROSS JOIN LATERAL (
            SELECT jsonb_agg(a.endpoint ORDER BY a.n) AS ends
            FROM jsonb_array_elements_text(r.result->'apply') WITH ORDINALITY AS a(endpoint, n)
            WHERE r.result->>(a.endpoint || 'At') IS NULL
          ) AS g
          WHERE r.result->>'state' = 'missing' AND g.ends IS NOT NULL
        ), returned AS (
          SELECT DISTINCT ON (c.overtime_case_id) c.overtime_case_id AS case_id, a.case_id AS correction_id
          FROM hr.overtime_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          JOIN hr.overtime_request AS o ON o.case_id = c.overtime_case_id
          WHERE c.employee_id = p_personal AND o.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.overtime_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.overtime_case_id = c.overtime_case_id AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
          ORDER BY c.overtime_case_id, a.case_id DESC
        )
        SELECT coalesce(jsonb_agg(i.item ORDER BY i.item->>'date' DESC, i.starts_at NULLS FIRST, i.n), '[]'::jsonb)
        FROM (
          SELECT c.item, NULL::timestamptz AS starts_at, c.n
          FROM jsonb_array_elements(result->'corrections') WITH ORDINALITY AS c(item, n)
          UNION ALL
          SELECT jsonb_build_object('date', o.work_date,
            'overtime', jsonb_build_object('startsAt', o.starts_at, 'endsAt', o.ends_at),
            'missing', coalesce(m.ends, '[]'::jsonb), 'caseId', r.correction_id::text, 'reason', (
              SELECT ev.reason FROM hr.approval_case_event AS ev
              WHERE ev.case_id = r.correction_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1)),
            o.starts_at, o.case_id
          FROM missing AS m FULL JOIN returned AS r USING (case_id)
          JOIN hr.overtime_request AS o USING (case_id)
        ) AS i));
    END IF;

    -- Overtime returned to them that can still be sent again and has not been asked for anew.
    IF p_card IS NULL OR p_card = 'overtime' THEN
      result := result || jsonb_build_object('overtime', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('caseId', a.case_id::text, 'startsAt', o.starts_at,
          'endsAt', o.ends_at, 'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60,
          'compensation', o.compensation, 'reason', (
            SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = a.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY o.starts_at DESC, a.case_id DESC), '[]'::jsonb)
        FROM hr.overtime_request AS o
        JOIN hr.approval_case AS a ON a.case_id = o.case_id
        WHERE o.employee_id = p_personal AND a.status = 'returned' AND a.closed_at >= returned_since
          AND (o.starts_at AT TIME ZONE 'Asia/Taipei')::date >= hr.overtime_start_date()
          AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
          AND NOT EXISTS (
            SELECT 1 FROM hr.overtime_request AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
            WHERE l.employee_id = o.employee_id AND l.starts_at < o.ends_at AND l.ends_at > o.starts_at
              AND b.case_id > a.case_id AND b.status IN ('submitted', 'approved'))));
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

CREATE OR REPLACE FUNCTION hr.my_attention_items(p_login bytea, p_due_day integer, p_card text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  IF p_card IS NULL OR p_card NOT IN ('corrections', 'leave', 'overtime', 'roster', 'profile', 'calendar') THEN
    RETURN jsonb_build_object('status', 400, 'error', '找不到這項功能的待處理事項。');
  END IF;
  RETURN jsonb_build_object('items',
    coalesce(hr.home_attention_items(viewer, viewer, p_due_day, p_card)->p_card, '[]'::jsonb));
END;
$function$;

-- A system administrator taking someone's place asks for and follows overtime as that person.
CREATE OR REPLACE FUNCTION hr.admin_identity_switch_request(p_login bytea, p_switch bytea, p_request jsonb, p_due_day integer, p_hospital_only boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE
  operator integer;
  target_id integer;
  target jsonb;
  current_switch hr.admin_identity_switch%ROWTYPE;
  original_expiry timestamptz;
  operation text:=p_request->>'action';
  period date;
  result jsonb;
  writes boolean:=operation IN ('start','stop','saveDraft','memberSubmit','memberWithdraw','aggregate',
    'withdraw','approve','return','reject','returnMember','correctionSubmit','correctionWithdraw','approvalReview',
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline','overtimeSubmit','overtimeWithdraw');
BEGIN
  IF writes THEN
    SELECT s.expires_at INTO original_expiry FROM hr.line_login_session AS s
    WHERE s.token_hash=p_login AND s.expires_at>clock_timestamp() FOR UPDATE;
  END IF;
  SELECT i.employee_id INTO operator FROM hr.line_login_identity(p_login) AS i;
  IF operator IS NULL OR (writes AND original_expiry IS NULL) THEN
    RETURN hr.roster_approval_error(401,'請重新登入。');
  END IF;
  IF operation='stop' THEN
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login
      AND operator_employee_id=operator AND ended_at IS NULL;
    RETURN jsonb_build_object('ended',true);
  END IF;
  IF writes THEN
    PERFORM 1 FROM hr.system_admin_grant AS g WHERE g.employee_id=operator AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(403,'此操作限系統管理者。'); END IF;
  ELSIF NOT hr.has_system_admin_grant(operator) THEN
    RETURN hr.roster_approval_error(403,'此功能限系統管理者。');
  END IF;

  IF operation='targets' THEN
    RETURN jsonb_build_object('people',coalesce((SELECT jsonb_agg(person ORDER BY (person->>'canReview')::boolean DESC,e.employee_no)
      FROM hr.employee AS e CROSS JOIN LATERAL hr.admin_switch_person(e.employee_id) AS p(person)
      WHERE e.employee_id<>operator AND person IS NOT NULL AND (NOT p_hospital_only OR EXISTS (
        SELECT 1 FROM hr.roster_approval_path(e.department_id) WHERE department_id=1
      ))),'[]'));
  END IF;

  IF operation='start' THEN
    target_id:=(p_request->>'employeeId')::integer;
    target:=hr.admin_switch_person(target_id);
    IF target IS NULL OR target_id=operator OR (p_hospital_only AND NOT EXISTS (
      SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
      WHERE e.employee_id=target_id AND p.department_id=1
    )) THEN RETURN hr.roster_approval_error(404,'找不到可切換的在職員工。'); END IF;
    IF p_switch IS NULL OR octet_length(p_switch)<>32 OR p_switch=p_login OR original_expiry<=clock_timestamp() THEN
      RETURN hr.roster_approval_error(400,'切換工作階段無效，請重試。');
    END IF;
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login AND ended_at IS NULL;
    INSERT INTO hr.admin_identity_switch(operator_employee_id,target_employee_id,login_hash,switch_hash,expires_at)
    VALUES(operator,target_id,p_login,p_switch,original_expiry) RETURNING * INTO current_switch;
    RETURN jsonb_build_object('switchId',current_switch.switch_id::text,'person',target,'expiresAt',original_expiry);
  END IF;

  SELECT s.* INTO current_switch FROM hr.admin_identity_switch AS s WHERE s.switch_hash=p_switch AND s.login_hash=p_login
    AND s.operator_employee_id=operator AND s.ended_at IS NULL AND s.expires_at>clock_timestamp();
  target:=hr.admin_switch_person(current_switch.target_employee_id);
  IF current_switch.switch_id IS NULL OR target IS NULL OR (p_hospital_only AND NOT EXISTS (
    SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
    WHERE e.employee_id=current_switch.target_employee_id AND p.department_id=1
  )) THEN
    RETURN hr.roster_approval_error(409,'驗收身分已結束，請切回本人。');
  END IF;
  IF operation='status' THEN RETURN jsonb_build_object('switchId',current_switch.switch_id::text,
    'person',target,'expiresAt',current_switch.expires_at); END IF;
  IF operation='workspace' THEN
    RETURN hr.admin_switch_workspace(current_switch.target_employee_id,(p_request->>'unitId')::integer,p_hospital_only);
  END IF;
  IF operation IN ('draft','unitView') THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
    result:=CASE operation
      WHEN 'draft' THEN hr.admin_switch_draft(current_switch.target_employee_id,(p_request->>'unitId')::integer,period,p_hospital_only)
      ELSE hr.roster_unit_view(current_switch.target_employee_id,(p_request->>'unitId')::integer,period) END;
    RETURN coalesce(result,hr.roster_approval_error(404,'找不到可查看的排班單位。'));
  END IF;
  IF operation='attendance' THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查打卡紀錄月份。');
    END IF;
    RETURN hr.attendance_month(current_switch.target_employee_id,((p_request->>'month')||'-01')::date);
  END IF;
  IF operation='unitAttendance' THEN
    RETURN hr.unit_attendance(current_switch.target_employee_id,p_request);
  END IF;
  IF operation IN ('corrections','correctionRoute','correctionCase') THEN
    RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase','swapPeople','swapDates','swapQuote') THEN
    RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('overtimes','overtimeQuote','overtimeRoute','overtimeCase') THEN
    RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('approvalInbox','approvalCase') THEN
    RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation='homeAttention' THEN
    RETURN hr.home_attention_counts(current_switch.target_employee_id,NULL,p_due_day);
  END IF;
  IF operation='homeAttentionItems' THEN
    IF coalesce(p_request->>'card','') NOT IN ('corrections','leave','overtime','roster') THEN
      RETURN hr.roster_approval_error(400,'找不到這項功能的待處理事項。');
    END IF;
    RETURN jsonb_build_object('items',coalesce(hr.home_attention_items(current_switch.target_employee_id,NULL,
      p_due_day,p_request->>'card')->(p_request->>'card'),'[]'::jsonb));
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase','reviewInbox') THEN
    RETURN hr.roster_approval_request(current_switch.target_employee_id,p_request,p_due_day);
  END IF;
  IF writes THEN
    IF p_request->>'switchId' IS DISTINCT FROM current_switch.switch_id::text THEN
      RETURN hr.roster_approval_error(409,'驗收身分已變更，請重新載入再操作。');
    END IF;
    IF operation IN ('correctionSubmit','correctionWithdraw') THEN
      RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline') THEN
      RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('overtimeSubmit','overtimeWithdraw') THEN
      RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation='approvalReview' THEN
      RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    RETURN hr.admin_switch_write(current_switch,p_request,p_due_day);
  END IF;
  RETURN hr.roster_approval_error(400,'無法執行此驗收操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422,'驗收操作資料格式有誤。');
END;
$function$;

-- Managers are told of overtime and of the 補打卡 of overtime waiting on them, without the reasons.
CREATE OR REPLACE FUNCTION hr.email_due_items()
RETURNS TABLE(event_key text, recipient_id integer, kind text, case_id bigint, item jsonb) LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  WITH case_steps AS (
    -- A manager's step as 主管簽核 lists it, once no approval or confirmation waits before it; a confirmation as soon
    -- as the case is sent, all of them at once.
    SELECT a.case_id, a.employee_id AS applicant_id, a.department_id, a.submitted_at, s.position,
      s.employee_id AS recipient_id,
      CASE WHEN s.action = 'confirm' THEN CASE a.case_type WHEN 'leave' THEN 'leave_confirm'
          WHEN 'leave_cancel' THEN 'leave_cancel_confirm' ELSE 'swap_confirm' END
        ELSE a.case_type END AS kind
    FROM hr.approval_case AS a JOIN hr.approval_case_step AS s ON s.case_id = a.case_id
    WHERE a.status = 'submitted' AND s.status = 'waiting' AND s.employee_id IS NOT NULL
      AND CASE s.action
        WHEN 'confirm' THEN a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
        WHEN 'approve' THEN a.block_reason IS NULL AND NOT EXISTS (
            SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action IN ('approve', 'confirm') AND e.status = 'waiting' AND e.position < s.position)
          AND hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
        ELSE false END
  ), case_items AS (
    SELECT format('case:%s:%s', c.case_id, c.position) AS event_key, c.recipient_id, c.kind, c.case_id,
      e.name AS applicant, d.name AS unit, c.submitted_at,
      format(CASE c.kind WHEN 'punch_correction' THEN '/approvals?type=corrections&case=%s'
        WHEN 'profile_change' THEN '/approvals?type=profile&case=%s'
        WHEN 'leave' THEN '/approvals?type=leave&case=%s' WHEN 'shift_swap' THEN '/approvals?type=leave&case=%s'
        WHEN 'leave_cancel' THEN '/approvals?type=leave&case=%s' WHEN 'overtime' THEN '/approvals?type=overtime&case=%s'
        WHEN 'overtime_correction' THEN '/approvals?type=corrections&case=%s' ELSE '/leave?case=%s' END, c.case_id) AS path,
      -- What the cards of 主管簽核 show, without who and when; a colleague covering a shift sees only those shifts.
      coalesce(CASE c.kind
        WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
        WHEN 'profile_change' THEN hr.profile_change_card(c.case_id)
        WHEN 'leave' THEN hr.leave_request_card(c.case_id)
        WHEN 'leave_cancel' THEN hr.leave_cancel_card(c.case_id)
        WHEN 'overtime' THEN hr.overtime_card(c.case_id)
        WHEN 'overtime_correction' THEN hr.overtime_correction_card(c.case_id)
        WHEN 'leave_cancel_confirm' THEN jsonb_build_object('shifts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', o.item->'date', 'day', hr.roster_day_label(o.item->'before'))
            ORDER BY o.item->>'date')
          FROM hr.leave_cancellation AS x CROSS JOIN jsonb_array_elements(x.covers) AS o(item)
          WHERE x.case_id = c.case_id AND (o.item->>'employeeId')::integer = c.recipient_id), '[]'::jsonb))
        WHEN 'leave_confirm' THEN jsonb_build_object('shifts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', x.work_date, 'day', hr.roster_day_label(x.after_day))
            ORDER BY x.work_date)
          FROM hr.leave_substitute AS x WHERE x.case_id = c.case_id AND x.employee_id = c.recipient_id), '[]'::jsonb))
        ELSE hr.shift_swap_card(c.case_id) END
        - ARRAY['kind', 'caseId', 'applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason'],
        '{}'::jsonb) AS details
    FROM case_steps AS c
    JOIN hr.employee AS e ON e.employee_id = c.applicant_id
    JOIN hr.department AS d ON d.department_id = c.department_id
  ), roster_approvers AS (
    SELECT DISTINCT s.employee_id FROM hr.roster_approval_step AS s
    JOIN hr.roster_approval_case AS a ON a.case_id = s.case_id JOIN hr.roster_version AS v ON v.version_id = a.version_id
    WHERE v.status = 'submitted' AND s.status = 'waiting' AND s.action = 'approve' AND s.employee_id IS NOT NULL
  ), roster_cases AS (
    -- A roster case at the actor's step, as 主管簽核 counts it: not one the actor is only told of.
    SELECT r.employee_id AS recipient_id, p.case_id FROM roster_approvers AS r
    CROSS JOIN LATERAL hr.roster_review_pending(r.employee_id, NULL) AS p
    WHERE NOT hr.roster_review_notice(r.employee_id, p.case_id)
  ), roster_case_items AS (
    SELECT format('roster_case:%s:%s', r.case_id, step.position) AS event_key, r.recipient_id,
      'roster_approve'::text AS kind, r.case_id, sender.name AS applicant, d.name AS unit, a.submitted_at,
      format('/approvals?month=%s&case=%s&from=inbox', to_char(v.month_start, 'YYYY-MM'), r.case_id) AS path,
      jsonb_build_object('month', to_char(v.month_start, 'YYYY-MM'), 'units', coalesce((
        SELECT jsonb_agg(u.name ORDER BY u.sort_order, u.department_id) FROM hr.roster_review_case_units(r.case_id) AS cu
        JOIN hr.department AS u ON u.department_id = cu.unit_id), '[]'::jsonb)) AS details
    FROM roster_cases AS r
    JOIN hr.roster_approval_case AS a ON a.case_id = r.case_id
    JOIN hr.roster_version AS v ON v.version_id = a.version_id
    JOIN hr.department AS d ON d.department_id = v.department_id
    LEFT JOIN hr.employee AS sender ON sender.employee_id = a.submitted_by
    CROSS JOIN LATERAL (
      SELECT min(s.position) AS position FROM hr.roster_approval_step AS s
      WHERE s.case_id = r.case_id AND s.status = 'waiting' AND s.action = 'approve'
    ) AS step
  ), roster_pairs AS (
    -- A unit has rosters to send only with members' rosters submitted and not yet in a case.
    SELECT DISTINCT s.department_id, s.month_start FROM hr.roster_member_submission AS s
    WHERE s.status = 'submitted' AND NOT hr.roster_member_is_aggregated(s.submission_id)
  ), roster_senders AS (
    SELECT DISTINCT m.employee_id FROM hr.approval_active_assignments() AS m
  ), roster_ready AS MATERIALIZED (
    -- As 主管簽核 calls a unit ready to send for the actor: active and staffed, the actor's to send, not covered by a
    -- case at the actor, with a batch, and ready. Worked out once per unit, month and actor, before the batch is listed.
    SELECT x.employee_id AS recipient_id, p.department_id, p.month_start
    FROM roster_pairs AS p JOIN hr.department AS d ON d.department_id = p.department_id CROSS JOIN roster_senders AS x
    WHERE CASE
      WHEN NOT d.is_active OR NOT EXISTS (
        SELECT 1 FROM hr.employee AS e WHERE e.department_id = d.department_id AND e.employment_status = 'active')
        THEN false
      WHEN NOT hr.roster_unit_can_submit(x.employee_id, p.department_id) THEN false
      WHEN EXISTS (
        SELECT 1 FROM hr.roster_review_pending(x.employee_id, p.month_start) AS rp
        CROSS JOIN LATERAL hr.roster_review_case_units(rp.case_id) AS cu WHERE cu.unit_id = p.department_id)
        THEN false
      WHEN NOT EXISTS (SELECT 1 FROM hr.roster_unit_batch(p.department_id, p.month_start)) THEN false
      ELSE hr.roster_unit_stage(x.employee_id, p.department_id, p.month_start)->>'status' = 'ready' END
  ), roster_send_items AS (
    SELECT format('roster_submission:%s', b.submission_id) AS event_key, r.recipient_id, 'roster_send'::text AS kind,
      NULL::bigint AS case_id, e.name AS applicant, d.name AS unit, s.submitted_at,
      format('/approvals?month=%s&unit=%s#review-stage-title', to_char(r.month_start, 'YYYY-MM'), r.department_id) AS path,
      jsonb_build_object('unitId', r.department_id, 'month', to_char(r.month_start, 'YYYY-MM'), 'member', e.name) AS details
    FROM roster_ready AS r
    CROSS JOIN LATERAL hr.roster_unit_batch(r.department_id, r.month_start) AS b
    JOIN hr.roster_member_submission AS s ON s.submission_id = b.submission_id
    JOIN hr.employee AS e ON e.employee_id = b.employee_id
    JOIN hr.department AS d ON d.department_id = r.department_id
  ), items AS (
    SELECT * FROM case_items
    UNION ALL SELECT * FROM roster_case_items
    UNION ALL SELECT * FROM roster_send_items
  )
  SELECT i.event_key, i.recipient_id, i.kind, i.case_id,
    jsonb_build_object('key', i.event_key, 'kind', i.kind, 'caseId', i.case_id::text, 'path', i.path,
      'applicant', i.applicant, 'unit', i.unit, 'submittedAt', i.submitted_at, 'details', i.details)
  FROM items AS i
$function$;

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.overtime_request', 'TABLE hr.overtime_correction',
    'FUNCTION hr.overtime_work_date(integer, timestamptz, timestamptz)',
    'FUNCTION hr.overtime_results(integer, date, date, bigint)', 'FUNCTION hr.overtime_start_date()',
    'FUNCTION hr.overtime_usage(integer, date, integer)',
    'FUNCTION hr.overtime_quote(integer, timestamptz, timestamptz, bigint)', 'FUNCTION hr.overtime_card(bigint)',
    'FUNCTION hr.overtime_detail(integer, bigint)', 'FUNCTION hr.overtime_request_request(integer, jsonb, bigint)',
    'FUNCTION hr.my_overtime_requests(bytea, jsonb)', 'FUNCTION hr.overtime_correction_card(bigint)',
    'FUNCTION hr.overtime_correction_detail(integer, bigint)',
    'FUNCTION hr.overtime_correction_request(integer, jsonb, bigint)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_overtime_requests(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
