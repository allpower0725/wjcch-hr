-- Compensating script for 20261224180000_drop_overtime_start_date.
-- Run as the database owner in one transaction (psql -1). It creates hr.overtime_start_date again as it was, with
-- 2026-12-23, puts the five functions that look at it back and removes the journal row. No other row is changed; overtime
-- from before that day keeps its case, but a returned one can no longer be sent again.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.overtime_start_date()
 RETURNS date
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT DATE '2026-12-23'
$function$;

CREATE OR REPLACE FUNCTION hr.overtime_quote(p_employee integer, p_starts timestamp with time zone, p_ends timestamp with time zone, p_previous bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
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

CREATE OR REPLACE FUNCTION hr.overtime_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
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

CREATE OR REPLACE FUNCTION hr.overtime_request_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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

DO $permissions$
DECLARE
  principal name;
BEGIN
  REVOKE ALL ON FUNCTION hr.overtime_start_date() FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.overtime_start_date() FROM %I', principal);
  END LOOP;
END;
$permissions$;

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261224180000_drop_overtime_start_date';
