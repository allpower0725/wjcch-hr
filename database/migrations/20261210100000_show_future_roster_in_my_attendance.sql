SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 我的打卡紀錄 shows its calendar a whole month at a time. Days after today carry their effective roster, which
-- hr.attendance_shifts marks as upcoming without judging and without punches, so the page can offer shift changes and
-- leave on them. A month can be opened up to the last month of the employee's effective roster, and at least up to this
-- month. Only this function changes: its signature, owner and grants stay, and no row is written.
CREATE OR REPLACE FUNCTION hr.my_attendance(p_login bytea, p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
  hired date;
  earliest date;
  latest date;
  last_month date;
  today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := (date_trunc('month', now() AT TIME ZONE 'Asia/Taipei'))::date;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  -- The last month worth opening: this month, or the month of the latest effective roster day when that is later.
  SELECT max(d.work_date) INTO latest FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = viewer AND v.status = 'effective';
  last_month := greatest(this_month, date_trunc('month', latest::timestamp)::date);
  IF p_month IS NULL OR extract(day FROM p_month) <> 1 OR p_month < DATE '2000-01-01' OR p_month > last_month THEN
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
      ELSE greatest(earliest, hired) END::timestamp)::date), 'YYYY-MM'),
    'lastMonth', to_char(last_month, 'YYYY-MM')
  ) || hr.attendance_shifts(viewer, p_month, (p_month + interval '1 month')::date - 1);
END;
$$;

RESET ROLE;
