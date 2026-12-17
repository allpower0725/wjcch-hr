SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- The 請假 form picks its start and end from the days the employee works instead of typing them: hr.leave_request_request
-- `leaves` also lists leaveDays, each effective work day from the later of the month's first day and seven days ago to
-- the end of the last month with an effective roster, with its shift and the times of each part. Everything else the
-- function does stays as 20261216120000_add_shift_swaps left it. No row is written, and no table, column, index,
-- constraint or privilege changes; CREATE OR REPLACE keeps the function's owner and privileges.

-- What an employee does on the 請假/調班 page: list a month with their swaps, what waits for their confirmation and the
-- days a leave can start or end on, see the hours a leave would take (and whether a 代班人 can cover it), preview the
-- route, send a leave (again after a return), withdraw one before anyone acted, and open one. 調班 actions go to
-- hr.shift_swap_request. p_switch is the identity switch an administrator acts through, recorded on the case and its
-- events.
CREATE OR REPLACE FUNCTION hr.leave_request_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  first_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '12 months')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  kinds constant text[] := ARRAY['personal', 'sick', 'marriage', 'funeral', 'maternity', 'official', 'annual'];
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
  v_substitute integer;
  v_plan jsonb;
  v_problem text;
  v_cover jsonb;
  v_type text;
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
      -- Leave starting in the month and swaps with either date in it; the assignee is whoever the case waits for,
      -- the colleague who has to agree included, and whether that colleague is who it waits for.
      'applications', coalesce((
        SELECT jsonb_agg(x.item || jsonb_build_object('caseId', x.case_id::text, 'status', x.status,
          'submittedAt', x.submitted_at, 'blockReason', x.block_reason,
          'assignee', (
            SELECT n.name FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action IN ('approve', 'confirm')
              AND s.status = 'waiting'
            ORDER BY s.position LIMIT 1),
          'confirming', EXISTS (SELECT 1 FROM hr.approval_case_step AS s
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action = 'confirm' AND s.status = 'waiting'),
          'declined', EXISTS (SELECT 1 FROM hr.approval_case_event AS ev
            WHERE ev.case_id = x.case_id AND ev.action = 'decline'))
          ORDER BY x.sort_at DESC, x.case_id DESC)
        FROM (
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, l.starts_at AS sort_at,
            jsonb_build_object('kind', 'leave', 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
              'minutes', l.minutes, 'late', l.late_reason IS NOT NULL, 'substitute', c.name) AS item
          FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          LEFT JOIN hr.employee AS c ON c.employee_id = l.substitute_employee_id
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
      -- 調班 and 代班 waiting for this employee to agree; a 代班人 is not told the type or the reason of the leave.
      'confirmations', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text,
          'kind', CASE a.case_type WHEN 'shift_swap' THEN 'swap' ELSE 'substitute' END,
          'applicant', jsonb_build_object('name', e.name, 'unit', d.name), 'submittedAt', a.submitted_at,
          'reason', w.reason, 'changes', hr.roster_change_labels(hr.roster_case_changes(a.case_id)))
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
    -- A 代班人 covers one whole shift.
    IF p_request->>'substituteId' IS NOT NULL THEN
      IF p_request->>'substituteId' !~ '^\d{1,9}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可代班的在職同仁。');
      END IF;
      v_substitute := (p_request->>'substituteId')::integer;
      v_problem := CASE
        WHEN jsonb_array_length(v_quote->'shifts') > 1 THEN '指定代班人時，請假範圍只能涵蓋一個班次。'
        WHEN jsonb_array_length(v_quote->'shifts') = 0 OR NOT (v_quote->'shifts'->0->>'whole')::boolean
          THEN '只有整班請假可以指定代班人。'
      END;
    END IF;
    IF operation = 'leaveQuote' THEN
      IF v_substitute IS NOT NULL THEN
        IF v_problem IS NULL THEN
          v_plan := hr.substitute_plan(p_actor, v_quote->'shifts'->0, v_substitute);
          v_problem := v_plan->>'problem';
          IF v_problem IS NULL AND hr.roster_case_busy(ARRAY[p_actor, v_substitute],
            ARRAY[(v_quote->'shifts'->0->>'date')::date], NULL) THEN
            v_problem := '這天已有處理中的調班或代班。';
          END IF;
        END IF;
        v_cover := jsonb_build_object('changes', hr.roster_change_labels(v_plan->'changes'), 'problem', v_problem);
      END IF;
      RETURN v_quote || jsonb_build_object('late', v_starts < statement_timestamp(), 'substitute', v_cover);
    END IF;
    IF v_problem IS NOT NULL THEN RETURN hr.roster_approval_error(422, v_problem); END IF;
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
    -- whole-shift leave beside a correction cannot slip in together. With a 代班人 both people are locked, in the
    -- same order as 調班, so two requests for the same colleague cannot both pass.
    PERFORM pg_advisory_xact_lock(7101, least(p_actor, coalesce(v_substitute, p_actor)));
    IF v_substitute IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(7101, greatest(p_actor, v_substitute));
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
    IF v_substitute IS NOT NULL THEN
      v_plan := hr.substitute_plan(p_actor, v_quote->'shifts'->0, v_substitute);
      IF v_plan->>'problem' IS NOT NULL THEN
        RETURN hr.roster_approval_error(422, v_plan->>'problem');
      END IF;
      IF hr.roster_case_busy(ARRAY[p_actor, v_substitute], ARRAY[(v_quote->'shifts'->0->>'date')::date], NULL) THEN
        RETURN hr.roster_approval_error(409, '這天已有處理中的調班或代班。');
      END IF;
    ELSIF hr.roster_case_busy(ARRAY[p_actor],
      ARRAY(SELECT (s->>'date')::date FROM jsonb_array_elements(v_quote->'shifts') AS s), NULL) THEN
      RETURN hr.roster_approval_error(409, '這班已有處理中的調班或代班申請。');
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'leave' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;

    BEGIN
      v_case := hr.approval_case_open(p_actor, 'leave', v_previous, p_switch, v_substitute);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason,
      late_reason, substitute_employee_id, substitute_days)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late,
      v_substitute, CASE WHEN v_substitute IS NOT NULL THEN v_plan->'days' END);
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
$$;

RESET ROLE;
