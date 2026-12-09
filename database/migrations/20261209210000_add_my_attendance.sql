SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 我的打卡紀錄: an employee's attendance, computed on every read from the effective roster and the raw punches of the
-- employee's punch accounts. Both functions are STABLE and only read; no table, column, index, view, trigger or setting
-- is added, and no row is written. Approved corrections and leave will later join the same computation.

-- One employee's attendance from p_from to p_to (Taipei dates), with every date that has an effective roster day or a
-- punch. Rules:
-- * The schedule in force for a date is its roster day in the latest effective version. A shift runs from its first
--   segment's start to its last segment's end; breaks between segments need no punches.
-- * A shift claims the punches from two hours before its start until two hours after its end. Where neighbouring
--   shifts are closer than four hours, the point halfway between them divides their punches, so a punch belongs to at
--   most one shift. Punches of both devices count alike; the device and punch_state do not decide anything.
-- * Times are compared in whole minutes with the seconds dropped. The earliest claimed punch is the clock-in, late
--   after the start; the latest is the clock-out, early before the end. When every claimed punch is at or before the
--   start there is only a clock-in, and when every one is at or after the end only a clock-out. A single punch inside
--   the shift cannot be told apart and is left for review. Other claimed punches are listed as extra punches.
-- * Until the claiming window closes the shift is still open: a clock-out must be at or after the end, and an endpoint
--   without a punch is pending, not missing. After the window, while a device of the employee has not reported since
--   it closed, missing endpoints wait for the sync. Without a punch account nothing can be missing.
-- * Employees who need not punch get their roster and punches without any judgement. Dates before the hire date or
--   after the resignation date are left out.
CREATE FUNCTION hr.attendance_shifts(p_employee integer, p_from date, p_to date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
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
    SELECT r.roster_day_id, r.work_date, r.day_kind, r.shift_code, r.shift_name, g.segments, g.starts_at, g.ends_at
    FROM roster AS r
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('start', s.starts_at, 'end', s.ends_at) ORDER BY s.segment_no) AS segments,
        min(s.starts_at) AS starts_at, max(s.ends_at) AS ends_at
      FROM hr.roster_day_segments(r.roster_row) AS s
      WHERE r.day_kind = 'work'
    ) AS g
  ), timed AS (
    SELECT s.roster_day_id, s.work_date, s.starts_at, s.ends_at,
      lag(s.ends_at) OVER w AS previous_end, lead(s.starts_at) OVER w AS next_start
    FROM shift AS s
    CROSS JOIN person AS p
    WHERE s.starts_at IS NOT NULL AND p.attendance_required
    WINDOW w AS (ORDER BY s.starts_at)
  ), window_ AS (
    SELECT t.roster_day_id, t.work_date, t.starts_at, t.ends_at,
      CASE WHEN t.previous_end IS NULL THEN t.starts_at - interval '2 hours'
        ELSE greatest(t.starts_at - interval '2 hours', t.previous_end + (t.starts_at - t.previous_end) / 2)
      END AS opens_at,
      CASE WHEN t.next_start IS NULL THEN t.ends_at + interval '2 hours'
        ELSE least(t.ends_at + interval '2 hours', t.ends_at + (t.next_start - t.ends_at) / 2)
      END AS closes_at
    FROM timed AS t
  ), punch AS (
    SELECT r.raw_punch_id, r.punched_at, w.roster_day_id, w.work_date
    FROM hr.raw_punch AS r
    JOIN account AS a ON a.punch_device_id = r.punch_device_id AND a.device_user_no = r.device_user_no
    CROSS JOIN person AS p
    LEFT JOIN window_ AS w ON r.punched_at >= w.opens_at AND r.punched_at < w.closes_at
    WHERE r.punched_at >= (p.first_day - 2)::timestamp AT TIME ZONE 'Asia/Taipei'
      AND r.punched_at < (p.last_day + 3)::timestamp AT TIME ZONE 'Asia/Taipei'
  ), claimed AS (
    SELECT w.roster_day_id, w.starts_at, w.ends_at, c.n, c.first_at, c.last_at, c.first_id, c.last_id,
      date_trunc('minute', c.first_at) AS first_min, date_trunc('minute', c.last_at) AS last_min,
      CASE WHEN now() < w.starts_at THEN 'upcoming' WHEN now() < w.closes_at THEN 'open'
        WHEN y.synced_at < w.closes_at THEN 'syncing' ELSE 'closed' END AS phase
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
      CASE WHEN c.n = 0 THEN NULL
        WHEN c.phase <> 'closed' THEN CASE WHEN c.first_min < c.ends_at THEN c.first_id END
        WHEN c.first_min >= c.ends_at THEN NULL
        WHEN c.last_min <= c.starts_at OR c.n > 1 THEN c.first_id
      END AS in_id,
      CASE WHEN c.n = 0 THEN NULL
        WHEN c.phase <> 'closed' THEN CASE WHEN c.last_min >= c.ends_at THEN c.last_id END
        WHEN c.last_min <= c.starts_at THEN NULL
        WHEN c.first_min >= c.ends_at OR c.n > 1 THEN c.last_id
      END AS out_id,
      CASE WHEN c.phase = 'closed' AND c.n = 1 AND c.first_min > c.starts_at AND c.first_min < c.ends_at
        THEN c.first_id END AS review_id
    FROM claimed AS c
  ), judged AS (
    SELECT p.roster_day_id, p.phase, p.in_id, p.out_id, p.review_id,
      CASE
        WHEN p.in_id IS NOT NULL THEN jsonb_build_object('at', p.first_at,
          'state', CASE WHEN p.first_min > p.starts_at THEN 'late' ELSE 'ok' END,
          'minutes', CASE WHEN p.first_min > p.starts_at THEN extract(epoch FROM p.first_min - p.starts_at)::integer / 60 END)
        WHEN p.review_id IS NOT NULL THEN jsonb_build_object('state', 'review')
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END AS clock_in,
      CASE
        WHEN p.out_id IS NOT NULL THEN jsonb_build_object('at', p.last_at,
          'state', CASE WHEN p.last_min < p.ends_at THEN 'early' ELSE 'ok' END,
          'minutes', CASE WHEN p.last_min < p.ends_at THEN extract(epoch FROM p.ends_at - p.last_min)::integer / 60 END)
        WHEN p.review_id IS NOT NULL THEN jsonb_build_object('state', 'review')
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END AS clock_out
    FROM paired AS p
    CROSS JOIN sync AS y
  ), day_shift AS (
    SELECT s.work_date AS on_date, jsonb_strip_nulls(jsonb_build_object('kind', s.day_kind, 'code', s.shift_code,
        'name', s.shift_name, 'segments', s.segments, 'start', s.starts_at, 'end', s.ends_at, 'phase', j.phase,
        'in', j.clock_in, 'out', j.clock_out)) AS shift
    FROM shift AS s
    LEFT JOIN judged AS j ON j.roster_day_id = s.roster_day_id
  ), day_punch AS (
    SELECT coalesce(u.work_date, (u.punched_at AT TIME ZONE 'Asia/Taipei')::date) AS on_date,
      jsonb_agg(jsonb_build_object('at', u.punched_at,
        'role', CASE u.raw_punch_id WHEN j.in_id THEN 'in' WHEN j.out_id THEN 'out' WHEN j.review_id THEN 'review'
          ELSE 'extra' END) ORDER BY u.punched_at, u.raw_punch_id) AS punches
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
$$;

-- The signed-in employee's own attendance for one month, up to today. Identity switching for acceptance tests does not
-- apply: the month always belongs to the person who actually signed in.
CREATE FUNCTION hr.my_attendance(p_login bytea, p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
  hired date;
  earliest date;
  today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := (date_trunc('month', now() AT TIME ZONE 'Asia/Taipei'))::date;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF p_month IS NULL OR extract(day FROM p_month) <> 1 OR p_month < DATE '2000-01-01' OR p_month > this_month THEN
    RETURN jsonb_build_object('status', 400, 'error', '查詢的月份有誤。');
  END IF;

  -- The first month worth opening: the earliest punch or effective roster day, but not before the hire date.
  SELECT e.hire_date INTO hired FROM hr.employee AS e WHERE e.employee_id = viewer;
  SELECT least(
    (SELECT min(r.punched_at AT TIME ZONE 'Asia/Taipei')::date FROM hr.raw_punch AS r
      JOIN hr.employee_device_mapping AS m ON m.punch_device_id = r.punch_device_id AND m.device_user_no = r.device_user_no
      WHERE m.employee_id = viewer),
    (SELECT min(d.work_date) FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = viewer AND v.status = 'effective')) INTO earliest;

  RETURN jsonb_build_object(
    'month', to_char(p_month, 'YYYY-MM'),
    'today', today,
    'firstMonth', to_char(least(this_month, date_trunc('month', CASE WHEN earliest IS NULL THEN today
      ELSE greatest(earliest, hired) END::timestamp)::date), 'YYYY-MM')
  ) || hr.attendance_shifts(viewer, p_month, least((p_month + interval '1 month')::date - 1, today));
END;
$$;

REVOKE ALL ON FUNCTION hr.attendance_shifts(integer, date, date), hr.my_attendance(bytea, date) FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.attendance_shifts(integer,date,date),hr.my_attendance(bytea,date) FROM %I',
      principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_attendance(bytea, date) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
