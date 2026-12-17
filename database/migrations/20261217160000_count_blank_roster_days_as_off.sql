SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- A day left blank on an effective roster is a day off. Units keep their rosters to the days people work and leave the
-- rest blank (未排), so 調班, 代班 and 請假 read such a day as a day off of that roster instead of a day without one:
-- * hr.roster_effective_day gives a blank day of a month the person is on an effective roster as an unscheduled day
--   off of that version; a person on no effective roster that month still has no day.
-- * hr.roster_day_content tells an unscheduled day from a day off saved on the roster.
-- * hr.roster_case_apply adds the day an approved case gives to a blank date and leaves a date blank again when the
--   case takes its shift away.
-- * hr.shift_swap_request finds the colleagues on an effective roster that month (not working that day, to cover).
-- * hr.leave_quote counts only the days outside any effective roster as missing.
-- No row is written, and no table, column, index, constraint or privilege changes; CREATE OR REPLACE keeps each
-- function's owner and privileges.

-- One person's day on p_date as the effective roster has it, the version that took effect last winning; a date left
-- blank in a month the person is on an effective roster is an unscheduled day off of that version. NULL off any
-- effective roster.
CREATE OR REPLACE FUNCTION hr.roster_effective_day(p_employee integer, p_date date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce((
    SELECT jsonb_build_object('employeeId', d.employee_id, 'date', d.work_date, 'versionId', v.version_id::text,
      'departmentId', v.department_id, 'monthStart', v.month_start, 'kind', d.day_kind, 'code', d.shift_code,
      'name', t.name, 'shiftTypeId', d.shift_type_id, 'shiftTypeVersionId', d.shift_type_version_id,
      'segments', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'start', to_char(s.starts_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
            'end', to_char(s.ends_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'))
          ORDER BY s.starts_at, s.segment_no)
        FROM hr.roster_day_segments(d) AS s
      ), '[]'::jsonb))
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    WHERE d.employee_id = p_employee AND d.work_date = p_date AND v.status = 'effective'
    ORDER BY v.effective_at DESC, v.version_id DESC
    LIMIT 1
  ), (
    SELECT jsonb_build_object('employeeId', p_employee, 'date', p_date, 'versionId', v.version_id::text,
      'departmentId', v.department_id, 'monthStart', v.month_start, 'kind', 'off', 'code', NULL, 'name', NULL,
      'shiftTypeId', NULL, 'shiftTypeVersionId', NULL, 'segments', '[]'::jsonb, 'unscheduled', true)
    FROM hr.roster_version AS v
    WHERE v.status = 'effective' AND v.month_start = date_trunc('month', p_date)::date
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = v.version_id AND d.employee_id = p_employee)
    ORDER BY v.effective_at DESC, v.version_id DESC
    LIMIT 1
  ))
$$;

-- What decides whether a roster day is still the one a request saw: everything but its version and notes, and whether
-- the day is left blank.
CREATE OR REPLACE FUNCTION hr.roster_day_content(p_day jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code', 'shiftTypeId', p_day->'shiftTypeId',
    'shiftTypeVersionId', p_day->'shiftTypeVersionId', 'segments', p_day->'segments',
    'unscheduled', p_day->'unscheduled')
$$;

-- Writes an approved case's changes as new effective versions: one for every unit and month whose effective version
-- holds a changed day, copied from that version with the changed days replaced; the version it replaces is kept as
-- superseded. A blank day given a shift gets a day of its own, and a day whose shift goes to a colleague who was left
-- blank that day is left blank too. Nothing is written, and P7104 says why, while someone involved has a roster still
-- being edited or approved that month, when a day is no longer what the request saw, or when the result would overlap.
CREATE OR REPLACE FUNCTION hr.roster_case_apply(p_case bigint, p_actor integer, p_changes jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  person integer;
  part record;
  replaced bigint;
  written bigint;
  item jsonb;
  target bigint;
BEGIN
  FOR person IN
    SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(p_changes) AS c ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7101, person);
  END LOOP;
  PERFORM pg_advisory_xact_lock(8292, 1);

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) AS c
    JOIN hr.roster_day AS d ON d.employee_id = (c->>'employeeId')::integer
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE v.status IN ('draft', 'submitted') AND v.month_start = date_trunc('month', (c->>'date')::date)::date
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '班表修改中，請待班表簽核完成後再處理。';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) AS c
    WHERE hr.roster_day_content(hr.roster_effective_day((c->>'employeeId')::integer, (c->>'date')::date))
      IS DISTINCT FROM hr.roster_day_content(c->'before')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '班表已異動，請退回申請人。';
  END IF;
  IF hr.roster_case_overlap(p_changes) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '調班後會有時段重疊，請退回申請人。';
  END IF;

  FOR part IN
    SELECT v.department_id, v.month_start, v.version_id, jsonb_agg(c ORDER BY c->>'date', c->>'employeeId') AS changes
    FROM jsonb_array_elements(p_changes) AS c
    JOIN hr.roster_version AS v
      ON v.version_id = (hr.roster_effective_day((c->>'employeeId')::integer, (c->>'date')::date)->>'versionId')::bigint
    GROUP BY v.department_id, v.month_start, v.version_id
    ORDER BY v.month_start, v.department_id
  LOOP
    SELECT v.version_id INTO replaced FROM hr.roster_version AS v WHERE v.version_id = part.version_id FOR UPDATE;
    UPDATE hr.roster_version SET status = 'superseded' WHERE version_id = replaced;
    INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id, effective_at,
      source_case_id)
    SELECT part.department_id, part.month_start, max(v.version_no) + 1, 'effective', p_actor, statement_timestamp(), p_case
    FROM hr.roster_version AS v WHERE v.department_id = part.department_id AND v.month_start = part.month_start
    RETURNING version_id INTO written;
    PERFORM hr.roster_copy_version_days(replaced, written, '{}');
    FOR item IN SELECT * FROM jsonb_array_elements(part.changes) LOOP
      IF item->'after'->>'unscheduled' = 'true' THEN
        DELETE FROM hr.roster_day
        WHERE version_id = written AND employee_id = (item->>'employeeId')::integer AND work_date = (item->>'date')::date;
        CONTINUE;
      END IF;
      IF item->'before'->>'unscheduled' = 'true' THEN
        INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind, shift_code, shift_type_id,
          shift_type_version_id)
        VALUES (written, (item->>'employeeId')::integer, (item->>'date')::date, item->'after'->>'kind',
          item->'after'->>'code', (item->'after'->>'shiftTypeId')::bigint,
          (item->'after'->>'shiftTypeVersionId')::bigint)
        RETURNING roster_day_id INTO target;
      ELSE
        UPDATE hr.roster_day SET day_kind = item->'after'->>'kind', shift_code = item->'after'->>'code',
          shift_type_id = (item->'after'->>'shiftTypeId')::bigint,
          shift_type_version_id = (item->'after'->>'shiftTypeVersionId')::bigint
        WHERE version_id = written AND employee_id = (item->>'employeeId')::integer AND work_date = (item->>'date')::date
        RETURNING roster_day_id INTO target;
        DELETE FROM hr.roster_shift_segment WHERE roster_day_id = target;
      END IF;
      IF item->'after'->>'shiftTypeVersionId' IS NULL THEN
        INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at)
        SELECT target, s.ordinality, (s.part->>'start')::timestamptz, (s.part->>'end')::timestamptz
        FROM jsonb_array_elements(item->'after'->'segments') WITH ORDINALITY AS s(part, ordinality);
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- What an employee does for 調班 and 代班 on the 請假/調班 page: find colleagues for a date, the dates a colleague can
-- swap, preview and send a swap (again after a return), and agree or decline when a colleague asked them. p_switch is
-- the identity switch an administrator acts through.
CREATE OR REPLACE FUNCTION hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  day_pattern constant text := '^\d{4}-\d{2}-\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  v_purpose text;
  v_date date;
  v_target_date date;
  v_target integer;
  v_mine jsonb;
  v_theirs jsonb;
  v_plan jsonb;
  v_problem text;
  v_note text;
  v_previous bigint;
  v_case bigint;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'date', '') !~ day_pattern THEN
      RETURN hr.roster_approval_error(422, '請檢查調班日期。');
    END IF;
    v_date := (p_request->>'date')::date;
  END IF;

  IF operation = 'swapPeople' THEN
    v_purpose := coalesce(p_request->>'purpose', 'swap');
    IF v_purpose NOT IN ('swap', 'substitute') THEN
      RETURN hr.roster_approval_error(422, '請檢查調班資料。');
    END IF;
    IF v_date < today THEN
      RETURN hr.roster_approval_error(422,
        CASE v_purpose WHEN 'swap' THEN '調班日期不能早於今天。' ELSE '代班的班次不能早於今天。' END);
    END IF;
    -- Colleagues on an effective roster that month (off that day, to cover a shift; a day left blank is a day off),
    -- without their rosters.
    RETURN jsonb_build_object('people', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
        ORDER BY d.name, e.employee_no)
      FROM (
        SELECT DISTINCT r.employee_id
        FROM hr.roster_day AS r JOIN hr.roster_version AS v ON v.version_id = r.version_id
        WHERE v.status = 'effective' AND v.month_start = date_trunc('month', v_date)::date
      ) AS r
      JOIN hr.employee AS e ON e.employee_id = r.employee_id
      LEFT JOIN hr.department AS d ON d.department_id = e.department_id
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(e.employee_id, v_date) AS day) AS x
      WHERE e.employment_status = 'active' AND e.employee_id <> p_actor
        AND (v_purpose = 'swap' OR x.day->>'kind' = 'off')
    ), '[]'::jsonb));
  END IF;

  IF operation IN ('swapDates', 'swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'targetId', '') !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_target := (p_request->>'targetId')::integer;
  END IF;

  IF operation = 'swapDates' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    IF v_target = p_actor
      OR NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = v_target AND employment_status = 'active') THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_mine := hr.roster_effective_day(p_actor, v_date);
    v_theirs := hr.roster_effective_day(v_target, v_date);
    -- The same date when both work it; otherwise the colleague's work days, up to the end of the next month, that
    -- are the applicant's days off, while the colleague is off on the applicant's date.
    RETURN jsonb_build_object('mine', hr.roster_day_label(v_mine), 'dates', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(t.day)) ORDER BY g.day)
      FROM generate_series(today::timestamp, date_trunc('month', v_date) + interval '2 months' - interval '1 day',
        interval '1 day') AS g(day)
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(v_target, g.day::date) AS day) AS t
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
      WHERE v_mine->>'kind' = 'work' AND t.day->>'kind' = 'work'
        AND (g.day::date = v_date OR (v_theirs->>'kind' = 'off' AND m.day->>'kind' = 'off'))
    ), '[]'::jsonb));
  END IF;

  IF operation IN ('swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'targetDate', '') !~ day_pattern THEN
      RETURN hr.roster_approval_error(422, '請檢查調班日期。');
    END IF;
    v_target_date := (p_request->>'targetDate')::date;
  END IF;

  IF operation = 'swapQuote' THEN
    v_plan := hr.shift_swap_plan(p_actor, v_date, v_target, v_target_date);
    v_problem := v_plan->>'problem';
    IF v_problem IS NULL
      AND hr.roster_case_busy(ARRAY[p_actor, v_target], ARRAY[v_date, v_target_date], NULL) THEN
      v_problem := '這天已有處理中的調班或代班。';
    END IF;
    RETURN jsonb_build_object('changes', hr.roster_change_labels(v_plan->'changes'), 'problem', v_problem);
  END IF;

  IF operation = 'swapSubmit' THEN
    v_note := nullif(btrim(p_request->>'reason', blank), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '調班說明最多 200 字。'); END IF;
    IF p_request->>'previousCaseId' IS NOT NULL THEN
      IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request->>'previousCaseId')::bigint;
    END IF;
    -- Both people's requests are sent one at a time, in the same order everywhere, with their leave and 補打卡.
    PERFORM pg_advisory_xact_lock(7101, least(p_actor, v_target));
    PERFORM pg_advisory_xact_lock(7101, greatest(p_actor, v_target));
    v_plan := hr.shift_swap_plan(p_actor, v_date, v_target, v_target_date);
    IF v_plan->>'problem' IS NOT NULL THEN
      RETURN hr.roster_approval_error(422, v_plan->>'problem');
    END IF;
    IF hr.roster_case_busy(ARRAY[p_actor, v_target], ARRAY[v_date, v_target_date], NULL) THEN
      RETURN hr.roster_approval_error(409, '這天已有處理中的調班或代班。');
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'shift_swap' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    BEGIN
      v_case := hr.approval_case_open(p_actor, 'shift_swap', v_previous, p_switch, v_target);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.shift_swap(case_id, employee_id, work_date, target_employee_id, target_date, days, reason)
    VALUES (v_case, p_actor, v_date, v_target, v_target_date, v_plan->'days', v_note);
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('swapConfirm', 'swapDecline') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查待確認的申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF NOT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s JOIN hr.approval_case AS a ON a.case_id = s.case_id
      WHERE s.case_id = v_case AND s.action = 'confirm' AND s.employee_id = p_actor
        AND a.case_type IN ('leave', 'shift_swap')
    ) THEN
      RETURN hr.roster_approval_error(404, '找不到這件待確認的申請。');
    END IF;
    RETURN hr.approval_case_review(p_actor, v_case, CASE operation WHEN 'swapConfirm' THEN 'confirm' ELSE 'decline' END,
      1, p_request->>'reason', NULL, p_switch);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查調班操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '調班資料格式有誤。');
END;
$$;

-- The minutes a leave from p_starts to p_ends takes from one employee's work: each effective work shift it meets (the
-- latest effective version of each date, as 我的打卡紀錄 reads it), with the minutes inside that shift's segments and
-- whether it covers them all. A shift belongs to the date it starts on, so the morning of the day after a night shift
-- counts against that night shift. missingDates are the days of the leave on no effective roster; a day left blank
-- on one is a day off.
CREATE OR REPLACE FUNCTION hr.leave_quote(p_employee integer, p_starts timestamptz, p_ends timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH span AS (
    SELECT (p_starts AT TIME ZONE 'Asia/Taipei')::date AS first_day,
      ((p_ends - interval '1 minute') AT TIME ZONE 'Asia/Taipei')::date AS last_day,
      tstzmultirange(tstzrange(p_starts, p_ends)) AS taken
  ), roster AS (
    SELECT DISTINCT ON (d.work_date) d AS roster_row, d.work_date, d.day_kind, d.shift_code, t.name::text AS shift_name
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    CROSS JOIN span AS s
    WHERE d.employee_id = p_employee AND v.status = 'effective' AND d.work_date BETWEEN s.first_day - 1 AND s.last_day
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ), shift AS (
    SELECT r.work_date, r.shift_code, r.shift_name, g.worked, g.starts_at, g.ends_at, g.worked * s.taken AS covered
    FROM roster AS r
    CROSS JOIN span AS s
    CROSS JOIN LATERAL (
      SELECT range_agg(tstzrange(x.starts_at, x.ends_at)) AS worked, min(x.starts_at) AS starts_at,
        max(x.ends_at) AS ends_at
      FROM hr.roster_day_segments(r.roster_row) AS x
    ) AS g
    WHERE r.day_kind = 'work' AND g.worked IS NOT NULL
  ), counted AS (
    SELECT s.*,
      (SELECT coalesce(sum(extract(epoch FROM upper(c) - lower(c))), 0)::integer / 60 FROM unnest(s.covered) AS c)
        AS minutes
    FROM shift AS s
  )
  SELECT jsonb_build_object(
    'minutes', coalesce((SELECT sum(c.minutes) FROM counted AS c), 0),
    'shifts', coalesce((
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('date', c.work_date, 'code', c.shift_code,
          'name', c.shift_name, 'start', c.starts_at, 'end', c.ends_at, 'minutes', c.minutes,
          'whole', c.covered = c.worked)) ORDER BY c.work_date)
      FROM counted AS c WHERE c.minutes > 0), '[]'::jsonb),
    'missingDates', coalesce((
      SELECT jsonb_agg(g.day::date ORDER BY g.day)
      FROM span AS s
      CROSS JOIN generate_series(s.first_day, s.last_day, interval '1 day') AS g(day)
      WHERE hr.roster_effective_day(p_employee, g.day::date) IS NULL), '[]'::jsonb))
$$;

RESET ROLE;
