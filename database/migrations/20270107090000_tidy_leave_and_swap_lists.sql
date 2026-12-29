SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- What the test of 請假/調班 found, second part: lists and rosters that read wrong.
-- * roster_unit_view also names the days people are wholly on approved leave, without saying that it is leave; whoever manages
--   the unit without being in it gets these days alone.
-- * 我的申請 lists what is still being decided in every month, and leave in each month it takes a shift of; the month's hours
--   go by each shift's work date.
-- * A returned leave or 調班 leaves 待處理事項 once a newer one for the same time is being decided or approved.
-- * Two people on the same shift of the same day are not offered a 調班, nor can they send one.
-- * Five functions change. No row is written and no grant changes.

CREATE OR REPLACE FUNCTION hr.roster_unit_view(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH viewer AS (
    SELECT 1 WHERE hr.roster_approval_scope(p_actor, p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), member AS (
    SELECT 1 FROM hr.employee AS e JOIN hr.department AS d USING (department_id)
    WHERE e.employee_id=p_actor AND e.department_id=p_unit AND e.employment_status='active' AND d.is_active
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), people AS (
    SELECT e.employee_id, e.employee_no, e.name, t.name AS job_title
    FROM member CROSS JOIN hr.employee AS e LEFT JOIN hr.job_title AS t USING (job_title_id)
    WHERE e.department_id=p_unit AND e.employment_status='active'
  ), absent AS (
    -- The effective shifts approved leave takes whole, in the month and the week either side of it.
    SELECT x.employee_id, x.work_date
    FROM viewer CROSS JOIN hr.employee AS e
    CROSS JOIN LATERAL (
      SELECT e.employee_id, s.work_date, y.taken
      FROM (SELECT range_agg(tstzrange(l.starts_at, l.ends_at)) AS taken, jsonb_agg(l.shifts) AS shifts
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
        WHERE l.employee_id=e.employee_id AND NOT l.by_day AND a.status='approved'
          AND l.starts_at < (p_month+interval '1 month 8 days')::timestamp AT TIME ZONE 'Asia/Taipei'
          AND l.ends_at > (p_month-interval '8 days')::timestamp AT TIME ZONE 'Asia/Taipei') AS y
      CROSS JOIN LATERAL (SELECT DISTINCT (d->>'date')::date AS work_date
        FROM jsonb_array_elements(y.shifts) AS c CROSS JOIN LATERAL jsonb_array_elements(c) AS d) AS s
    ) AS x
    CROSS JOIN LATERAL (SELECT hr.roster_effective_day(x.employee_id, x.work_date) AS day) AS r
    CROSS JOIN LATERAL (SELECT range_agg(tstzrange((p->>'start')::timestamptz, (p->>'end')::timestamptz)) AS worked
      FROM jsonb_array_elements(r.day->'segments') AS p) AS w
    WHERE e.department_id=p_unit AND e.employment_status='active' AND r.day->>'kind'='work' AND w.worked <@ x.taken
      AND x.work_date BETWEEN p_month-7 AND (p_month+interval '1 month')::date+6
  )
  -- Colleagues see that someone is off, not that it is leave; whoever manages the unit, reading its roster elsewhere, gets
  -- these days alone.
  SELECT jsonb_build_object('leaveDays', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', b.employee_id,
      'date', b.work_date) ORDER BY b.work_date, b.employee_id) FROM absent AS b), '[]'::jsonb))
    || coalesce((SELECT jsonb_build_object(
    'people', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'name', p.name,
      'jobTitle', p.job_title) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o
        WHERE o.department_id=p_unit), p.employee_id), p.employee_no) FROM people AS p), '[]'::jsonb),
    -- A colleague's day off reads 休假 whatever it is, so no one can tell who planned 特休假.
    'days', coalesce((SELECT jsonb_agg(CASE WHEN day->>'kind'='off' AND (day->>'employeeId')::integer<>p_actor
        THEN day - 'note' - 'shiftId' || '{"code":"OFF","name":"休假"}'::jsonb ELSE day - 'note' END ORDER BY day->>'date', (day->>'employeeId')::integer)
      FROM hr.roster_workspace_draft(p_unit, p_month,
        (SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id)) FROM people AS p)) AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.days) AS day), '[]'::jsonb),
    -- Colleagues see that someone is on 長假, not the 假別.
    'longLeaves', hr.long_leaves(ARRAY(SELECT p.employee_id FROM people AS p), p_month-7,
      (p_month+interval '1 month')::date+6, false))
  FROM member), '{}'::jsonb)
  FROM viewer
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
    'maternity', 'parental', 'compensatory'];
  last_month date;
  last_roster date;
  v_month date;
  v_date date;
  v_starts timestamptz;
  v_ends timestamptz;
  v_quote jsonb;
  v_minutes integer;
  v_note text;
  v_late text;
  v_previous bigint;
  v_since date;
  v_case bigint;
  v_body jsonb;
  v_annual jsonb;
  v_comp jsonb;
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
  -- 長假 is asked for by day: the first and the last day away.
  v_by_day boolean := coalesce(p_request->'byDay' = 'true'::jsonb, false);
  v_first date;
  v_last date;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit', 'swapConfirm', 'swapDecline') THEN
    RETURN hr.shift_swap_request(p_actor, p_request, p_switch);
  END IF;

  IF operation IN ('leaveQuote', 'leaveSubmit') AND p_request ? 'cancelCaseId' THEN
    RETURN hr.leave_cancel_request(p_actor, p_request, p_switch);
  END IF;

  -- A returned leave sent again within 30 days can start as early as it did, however long ago that was.
  IF operation IN ('leaves', 'leaveSubmit') AND p_request->>'previousCaseId' IS NOT NULL THEN
    IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    v_previous := (p_request->>'previousCaseId')::bigint;
    SELECT (l.starts_at AT TIME ZONE 'Asia/Taipei')::date INTO v_since
    FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE a.case_id = v_previous AND l.employee_id = p_actor AND a.status = 'returned'
      AND a.closed_at >= statement_timestamp() - interval '30 days';
  END IF;

  IF operation = 'leaves' THEN
    IF coalesce(p_request->>'month', '') !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422, '請檢查請假月份。');
    END IF;
    v_month := (p_request->>'month' || '-01')::date;
    SELECT greatest(this_month, max(v.month_start)) INTO last_roster
    FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE v.status = 'effective' AND d.employee_id = p_actor;
    -- A year back and a year ahead, further while a roster or 長假 (sent or approved) goes on after that.
    SELECT greatest(last_roster, (this_month + interval '12 months')::date,
      max(date_trunc('month', (l.ends_at AT TIME ZONE 'Asia/Taipei') - interval '1 day')::date)) INTO last_month
    FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_actor AND l.by_day AND a.status IN ('submitted', 'approved');
    IF v_month < first_month OR v_month > last_month THEN
      RETURN hr.roster_approval_error(422, '請假紀錄只能查看前後一年內的月份。');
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
      'annual', hr.annual_leave_balance(p_actor), 'comp', hr.comp_leave_balance(p_actor),
      -- Leave counts in the month of each shift's work date; 長假 by the month's effective shifts inside it, since one can run
      -- over many months.
      'monthMinutes', (
        SELECT coalesce(sum((s->>'minutes')::integer), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
        WHERE l.employee_id = p_actor AND a.status = 'approved' AND NOT l.by_day
          AND (s->>'date')::date >= v_month AND (s->>'date')::date < v_month + interval '1 month') + (
        SELECT coalesce(round(sum(extract(epoch FROM s.ends_at - s.starts_at)) / 60), 0)::integer
        FROM (
          SELECT DISTINCT ON (d.work_date) d AS day
          FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
          WHERE d.employee_id = p_actor AND v.status = 'effective' AND d.work_date >= v_month
            AND d.work_date < v_month + interval '1 month'
          ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
        ) AS r CROSS JOIN LATERAL hr.roster_day_segments(r.day) AS s
        WHERE (r.day).day_kind = 'work' AND EXISTS (
          SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND a.status = 'approved' AND l.by_day
            AND NOT isempty(hr.leave_taken(l, (r.day).work_date)))),
      -- Whatever is still being decided, in every month. Then leave with a shift in the month, 長假 from the month it was
      -- sent to the one it ends in (a withdrawn, rejected or dropped one
      -- only where it was sent, one given back also where it started), swaps with either date in it, and 銷假 where it
      -- was sent or where what it gives back starts; the assignee is whoever the case waits for:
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
              'minutes', l.minutes, 'byDay', l.by_day, 'days', CASE WHEN l.by_day
      THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - (l.starts_at AT TIME ZONE 'Asia/Taipei')::date END, 'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id)) AS item
          FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND CASE
            WHEN a.status = 'submitted' THEN true
            WHEN NOT l.by_day THEN EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS s
              WHERE (s->>'date')::date >= v_month AND (s->>'date')::date < v_month + interval '1 month')
            WHEN a.status IN ('withdrawn', 'rejected', 'dropped') THEN a.submitted_at >= v_starts AND a.submitted_at < v_ends
            WHEN a.status = 'cancelled' THEN a.submitted_at >= v_starts AND a.submitted_at < v_ends
              OR l.starts_at >= v_starts AND l.starts_at < v_ends
            ELSE least(l.starts_at, a.submitted_at) < v_ends AND l.ends_at > v_starts END
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason,
            least(w.work_date, w.target_date)::timestamp AT TIME ZONE 'Asia/Taipei',
            jsonb_build_object('kind', 'swap', 'date', w.work_date, 'targetDate', w.target_date, 'target', t.name)
          FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
          LEFT JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
          WHERE w.employee_id = p_actor AND (a.status = 'submitted' OR w.work_date >= v_month AND w.work_date < v_month + interval '1 month'
            OR w.target_date >= v_month AND w.target_date < v_month + interval '1 month')
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, coalesce(x.ends_at, l.starts_at),
            hr.leave_cancel_card(a.case_id)
              - ARRAY['applicant', 'employeeNo', 'unit', 'closedAt', 'status', 'blockReason', 'submittedAt']
              || jsonb_build_object('leaveCaseId', x.leave_case_id::text)
          FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
          JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
          WHERE x.employee_id = p_actor AND (a.status = 'submitted' OR a.submitted_at >= v_starts AND a.submitted_at < v_ends
            OR coalesce(x.ends_at, l.starts_at) >= v_starts AND coalesce(x.ends_at, l.starts_at) < v_ends)
        ) AS x
      ), '[]'::jsonb),
      -- 調班 and 代班 waiting for this employee to agree; a 代班人 is not told the type or the reason of the leave, and
      -- sees only the shifts they would take.
      'confirmations', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text,
          'kind', CASE a.case_type WHEN 'shift_swap' THEN 'swap' WHEN 'leave_cancel' THEN 'cancel'
            ELSE 'substitute' END,
          'applicant', jsonb_build_object('name', e.name, 'unit', d.name), 'submittedAt', a.submitted_at,
          'reason', w.reason, 'changes', hr.roster_change_labels(CASE WHEN a.case_type IN ('leave', 'leave_cancel') THEN (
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
      -- The days from today to the end of next month this employee works and has not begun to, for the 調班 form's first
      -- field.
      'workDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day)) ORDER BY g.day)
        FROM generate_series(today::timestamp, date_trunc('month', today) + interval '2 months' - interval '1 day',
          interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'work'
          AND ((m.day->'segments'->0->>'start')::timestamptz <= statement_timestamp()) IS NOT TRUE
      ), '[]'::jsonb),
      -- The days a leave can start or end on: the effective work days from the later of the month's first day and seven
      -- days ago (or the start of the returned leave being sent again) to the end of the last month with an effective
      -- roster, with the times of each part of the shift.
      'leaveDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day),
          'segments', m.day->'segments') ORDER BY g.day)
        FROM generate_series(greatest(v_month, least(today - 7, v_since))::timestamp,
          last_roster + interval '1 month' - interval '1 day', interval '1 day') AS g(day)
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
    IF v_by_day THEN
      IF coalesce(p_request->>'firstDate', '') !~ '^\d{4}-\d{2}-\d{2}$'
        OR coalesce(p_request->>'lastDate', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN hr.roster_approval_error(422, '請選擇開始與結束日期。');
      END IF;
      v_first := (p_request->>'firstDate')::date;
      v_last := (p_request->>'lastDate')::date;
      IF v_last < v_first THEN RETURN hr.roster_approval_error(422, '結束日不能早於開始日。'); END IF;
      IF v_last >= (v_first + interval '2 years')::date THEN
        RETURN hr.roster_approval_error(422, '長假一次最長 2 年。');
      END IF;
      IF p_request->>'type' = 'annual' THEN RETURN hr.roster_approval_error(422, '特休請改用「依班次」申請。'); END IF;
      IF p_request->>'type' = 'compensatory' THEN RETURN hr.roster_approval_error(422, '補休請改用「依班次」申請。'); END IF;
      v_starts := v_first::timestamp AT TIME ZONE 'Asia/Taipei';
      v_ends := (v_last + 1)::timestamp AT TIME ZONE 'Asia/Taipei';
      v_quote := hr.leave_day_quote(p_actor, v_first, v_last);
    ELSE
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
    END IF;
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
      IF (v_starts AT TIME ZONE 'Asia/Taipei')::date < least(today - 7, v_since) THEN
        RETURN hr.roster_approval_error(422, '只能補申請 7 天內的請假。');
      END IF;
      v_minutes := (v_quote->>'minutes')::integer;
      -- 長假 may cover no shift yet: its days are what is asked for.
      IF v_minutes = 0 AND NOT v_by_day THEN
        RETURN hr.roster_approval_error(422, '這段時間沒有需要請假的上班時段。');
      END IF;
      IF v_minutes < 30 AND NOT v_by_day THEN RETURN hr.roster_approval_error(422, '請假時數至少 0.5 小時。'); END IF;
      v_note := nullif(btrim(p_request->>'reason', blank), '');
      IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '請假說明最多 200 字。'); END IF;
      -- Leave that has already begun is a late request and says why; otherwise no late reason is kept. 長假 has begun
      -- once its first day is past.
      IF (CASE WHEN v_by_day THEN v_first < today ELSE v_starts < statement_timestamp() END) THEN
        v_late := btrim(p_request->>'lateReason', blank);
        IF coalesce(char_length(v_late), 0) NOT BETWEEN 1 AND 200 THEN
          RETURN hr.roster_approval_error(422, '請填寫補申請原因，最多 200 字。');
        END IF;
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
        || jsonb_build_object('late', CASE WHEN v_by_day THEN v_first < today ELSE v_starts < statement_timestamp() END,
          'substitutes', CASE WHEN v_covers IS NOT NULL
          THEN jsonb_build_object('changes', hr.roster_change_labels(v_changes), 'problems', v_problems) END);
    END IF;

    IF EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = p_actor AND a.status IN ('submitted', 'approved')
        -- 長假 goes by work dates, so an overnight shift ending on its first morning is not part of it.
        AND CASE
          WHEN l.by_day = v_by_day THEN tstzrange(l.starts_at, l.ends_at) && tstzrange(v_starts, v_ends)
          WHEN v_by_day THEN EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS s
            WHERE (s->>'date')::date BETWEEN v_first AND v_last)
          ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
            WHERE NOT isempty(hr.leave_taken(l, (s->>'date')::date))) END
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
    ELSIF p_request->>'type' = 'compensatory' THEN
      v_comp := hr.comp_leave_balance(p_actor);
      IF (v_comp->>'availableMinutes')::integer < v_minutes THEN
        RETURN hr.roster_approval_error(422, '補休餘額不足。');
      END IF;
    END IF;
    -- 長假 also meets a 調班 or 代班 that would give the applicant a shift on a day off inside it.
    IF hr.roster_case_busy(ARRAY[p_actor], CASE WHEN v_by_day
      THEN ARRAY(SELECT g.day::date FROM generate_series(v_first::timestamp, v_last::timestamp, interval '1 day') AS g(day))
      ELSE ARRAY(SELECT (s->>'date')::date FROM jsonb_array_elements(v_quote->'shifts') AS s) END, NULL) THEN
      RETURN hr.roster_approval_error(409, CASE WHEN v_by_day THEN '這段期間已有處理中的調班或代班申請。'
        ELSE '這班已有處理中的調班或代班申請。' END);
    END IF;
    -- Nor may one bring a shift to a day off the leave runs across: the leave would take it without its hours.
    IF NOT v_by_day AND hr.roster_case_incoming(p_actor, v_starts, v_ends) THEN
      RETURN hr.roster_approval_error(409, '這段期間已有處理中的調班或代班申請。');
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
        AND a.closed_at >= statement_timestamp() - interval '30 days'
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
      late_reason, by_day)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late,
      v_by_day);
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
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')) THEN
        RETURN hr.roster_approval_error(404, '找不到這件請假申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case,
        CASE WHEN p_request->'returned' = 'true'::jsonb THEN 'drop' ELSE 'withdraw' END, NULL, NULL, NULL, p_switch);
    END IF;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    v_body := CASE v_type WHEN 'shift_swap' THEN hr.shift_swap_detail(p_actor, v_case)
      WHEN 'leave_cancel' THEN hr.leave_cancel_detail(p_actor, v_case)
      ELSE hr.leave_request_detail(p_actor, v_case) END;
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件請假申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查請假操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '請假資料格式有誤。');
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
              || (SELECT jsonb_build_object('reason', ev.reason, 'declined', ev.action = 'decline')
                FROM hr.approval_case_event AS ev
                WHERE ev.case_id = a.case_id AND ev.action IN ('return', 'decline') ORDER BY ev.event_id DESC LIMIT 1)
          FROM hr.approval_case AS a
          LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
          LEFT JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
          WHERE a.employee_id = p_personal AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND CASE a.case_type
              -- As with overtime, one asked for anew at the same time takes its place.
              WHEN 'leave' THEN NOT EXISTS (
                SELECT 1 FROM hr.leave_request AS o JOIN hr.leave_request AS l ON l.employee_id = o.employee_id
                  AND l.case_id > o.case_id AND l.starts_at < o.ends_at AND l.ends_at > o.starts_at
                JOIN hr.approval_case AS b ON b.case_id = l.case_id AND b.status IN ('submitted', 'approved')
                WHERE o.case_id = a.case_id)
              WHEN 'leave_cancel' THEN EXISTS (
                SELECT 1 FROM hr.approval_case AS o WHERE o.case_id = x.leave_case_id AND o.status = 'approved')
                AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS y JOIN hr.approval_case AS b ON b.case_id = y.case_id
                  WHERE y.leave_case_id = x.leave_case_id AND y.case_id > x.case_id AND b.status IN ('submitted', 'approved'))
              -- A 調班 whose day is past cannot be sent again, only dropped.
              ELSE w.work_date >= today AND NOT EXISTS (
                SELECT 1 FROM hr.shift_swap AS y JOIN hr.approval_case AS b ON b.case_id = y.case_id
                WHERE y.employee_id = w.employee_id AND y.work_date = w.work_date AND y.case_id > w.case_id
                  AND b.status IN ('submitted', 'approved')) END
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

  -- After what waits, where the requests they sent stand since they last opened the page: one item a request, newest
  -- first. A returned one that waits above is not told twice. A unit's roster comes with the 班表 items, for the page of
  -- 主管簽核 to show.
  IF p_card IS DISTINCT FROM 'calendar' THEN
    SELECT result || coalesce(jsonb_object_agg(n.card, coalesce(result->n.card, '[]'::jsonb) || n.items), '{}'::jsonb)
    INTO result
    FROM (
      SELECT c.card, jsonb_agg(u.item ORDER BY u.happened_at DESC, u.event_key) AS items
      FROM (SELECT p_personal UNION SELECT p_own) AS w(person)
      CROSS JOIN LATERAL hr.approval_updates(w.person, returned_since) AS u
      CROSS JOIN LATERAL (SELECT CASE u.page WHEN 'approvals' THEN 'roster' ELSE u.page END AS card) AS c
      LEFT JOIN hr.home_feature_seen AS s ON s.employee_id = w.person AND s.feature = u.page
      WHERE w.person = CASE u.page WHEN 'profile' THEN p_own ELSE p_personal END AND (p_card IS NULL OR c.card = p_card)
        AND (s.seen_at IS NULL OR u.happened_at > s.seen_at)
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(result->c.card) AS i(item)
          WHERE CASE u.page WHEN 'approvals' THEN false
            WHEN 'roster' THEN i.item->>'status' = 'returned' AND u.item->>'state' = 'returned'
              AND i.item->>'month' = u.item->'details'->>'month' AND i.item->'unitId' = u.item->'details'->'unitId'
            ELSE i.item->>'caseId' = u.case_id::text END)
      GROUP BY c.card
    ) AS n;
  END IF;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  day_pattern constant text := '^\d{4}-\d{2}-\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  v_date date;
  v_target_date date;
  v_target integer;
  v_mine jsonb;
  v_theirs jsonb;
  v_plan jsonb;
  v_same boolean;
  v_problem text;
  v_note text;
  v_previous bigint;
  v_case bigint;
  v_position integer;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'date', '') !~ day_pattern THEN
      RETURN hr.roster_approval_error(422, '請檢查調班日期。');
    END IF;
    v_date := (p_request->>'date')::date;
    IF operation IN ('swapPeople', 'swapDates') AND v_date = today
      AND (hr.roster_effective_day(p_actor, v_date)->'segments'->0->>'start')::timestamptz <= statement_timestamp() THEN
      RETURN hr.roster_approval_error(422, '這班已開始，不能調班。');
    END IF;
  END IF;

  IF operation = 'swapPeople' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    -- Colleagues of the applicant's unit on an effective roster that month, without their rosters.
    RETURN jsonb_build_object('people', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
        ORDER BY e.employee_no)
      FROM (
        SELECT DISTINCT r.employee_id
        FROM hr.roster_day AS r JOIN hr.roster_version AS v ON v.version_id = r.version_id
        WHERE v.status = 'effective' AND v.month_start = date_trunc('month', v_date)::date
      ) AS r
      JOIN hr.employee AS e ON e.employee_id = r.employee_id
      JOIN hr.employee AS me ON me.employee_id = p_actor AND me.department_id = e.department_id
      JOIN hr.department AS d ON d.department_id = e.department_id
      WHERE e.employment_status = 'active' AND e.employee_id <> p_actor
    ), '[]'::jsonb));
  END IF;

  -- Without a colleague (targetId null or left out) the shift moves to a day off of the applicant's own.
  IF operation IN ('swapDates', 'swapQuote', 'swapSubmit') AND p_request->>'targetId' IS NOT NULL THEN
    IF coalesce(p_request->>'targetId', '') !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_target := (p_request->>'targetId')::integer;
    -- The page only offers the applicant's unit; one opened before that rule can still name someone else.
    IF EXISTS (
      SELECT 1 FROM hr.employee AS e JOIN hr.employee AS me ON me.employee_id = p_actor
      WHERE e.employee_id = v_target AND e.employment_status = 'active'
        AND e.department_id IS DISTINCT FROM me.department_id
    ) THEN
      RETURN hr.roster_approval_error(422, '只能和同單位的同仁調班，請重新整理後再選。');
    END IF;
  END IF;

  IF operation = 'swapDates' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    IF v_target IS NULL THEN
      v_mine := hr.roster_effective_day(p_actor, v_date);
      -- Today only while the shift, at its own hours, would still begin later.
      RETURN jsonb_build_object('mine', hr.roster_day_label(v_mine), 'dates', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day)
          || jsonb_build_object('name', m.day->'name')) ORDER BY g.day)
        FROM generate_series(today::timestamp, date_trunc('month', v_date) + interval '2 months' - interval '1 day',
          interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'off' AND v_mine->>'kind' = 'work'
          AND ((v_mine->'segments'->0->>'start')::timestamptz + (g.day::date - v_date) * interval '1 day'
            <= statement_timestamp()) IS NOT TRUE
      ), '[]'::jsonb));
    END IF;
    IF v_target = p_actor
      OR NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = v_target AND employment_status = 'active') THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_mine := hr.roster_effective_day(p_actor, v_date);
    v_theirs := hr.roster_effective_day(v_target, v_date);
    v_same := v_mine->>'kind' = 'work'
      AND hr.roster_day_content(v_mine) - 'shiftTypeVersionId' = hr.roster_day_content(v_theirs) - 'shiftTypeVersionId';
    -- The same date when both work it, unless on the same shift, which would change nothing; otherwise the colleague's work days, up to the end of the next month, that
    -- are the applicant's days off, while the colleague is off on the applicant's date.
    RETURN jsonb_build_object('mine', hr.roster_day_label(v_mine), 'sameShift', coalesce(v_same, false), 'dates', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(t.day)) ORDER BY g.day)
      FROM generate_series(today::timestamp, date_trunc('month', v_date) + interval '2 months' - interval '1 day',
        interval '1 day') AS g(day)
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(v_target, g.day::date) AS day) AS t
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
      WHERE v_mine->>'kind' = 'work' AND t.day->>'kind' = 'work'
        AND ((t.day->'segments'->0->>'start')::timestamptz <= statement_timestamp()) IS NOT TRUE
        AND (g.day::date = v_date AND v_same IS NOT TRUE OR (v_theirs->>'kind' = 'off' AND m.day->>'kind' = 'off'))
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
    -- The applicant's own days off are named, so 特休假 is seen to move with its day.
    RETURN jsonb_build_object('changes', CASE WHEN v_target IS NOT NULL THEN hr.roster_change_labels(v_plan->'changes')
      ELSE (
        SELECT coalesce(jsonb_agg(l.item || jsonb_build_object(
            'before', (l.item->'before') || jsonb_build_object('name', c.item->'before'->'name'),
            'after', (l.item->'after') || jsonb_build_object('name', c.item->'after'->'name')) ORDER BY l.ordinality), '[]'::jsonb)
        FROM jsonb_array_elements(hr.roster_change_labels(v_plan->'changes')) WITH ORDINALITY AS l(item, ordinality)
        JOIN jsonb_array_elements(v_plan->'changes') WITH ORDINALITY AS c(item, ordinality) USING (ordinality)) END,
      'problem', v_problem);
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
      v_case := hr.approval_case_open(p_actor, 'shift_swap', v_previous, p_switch,
        array_remove(ARRAY[v_target], NULL));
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
    -- The colleague answers on their own confirming step; a leave can have one for each 代班人.
    SELECT s.position INTO v_position
    FROM hr.approval_case_step AS s JOIN hr.approval_case AS a ON a.case_id = s.case_id
    WHERE s.case_id = v_case AND s.action = 'confirm' AND s.employee_id = p_actor
      AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel');
    IF NOT FOUND THEN
      RETURN hr.roster_approval_error(404, '找不到這件待確認的申請。');
    END IF;
    RETURN hr.approval_case_review(p_actor, v_case, CASE operation WHEN 'swapConfirm' THEN 'confirm' ELSE 'decline' END,
      v_position, p_request->>'reason', NULL, p_switch);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查調班操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '調班資料格式有誤。');
END;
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
  -- Without a colleague the shift moves to a day off of the person's own, p_target_date.
  own boolean := p_target IS NULL;
  mine_x jsonb;
  mine_y jsonb;
  theirs_x jsonb;
  theirs_y jsonb;
  v_days jsonb;
  v_changes jsonb;
  mine_conflict text;
  their_conflict text;
  problem text;
BEGIN
  IF p_date < today OR p_target_date < today THEN
    problem := '調班日期不能早於今天。';
  ELSIF own AND NOT apart THEN
    problem := '請選擇另一天的休假日。';
  ELSIF p_target = p_employee THEN
    problem := '不能和自己調班。';
  ELSIF NOT own AND NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_target AND employment_status = 'active') THEN
    problem := '找不到可調班的在職同仁。';
  -- 長假 takes its days whether or not they are rostered, so neither side can give or take a shift on them.
  ELSIF EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_employee AND l.by_day AND a.status IN ('submitted', 'approved')
      AND (NOT isempty(hr.leave_taken(l, p_date)) OR NOT isempty(hr.leave_taken(l, p_target_date)))
  ) THEN
    problem := '你這天已有長假申請，不能調班。';
  ELSIF EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_target AND l.by_day AND a.status IN ('submitted', 'approved')
      AND (NOT isempty(hr.leave_taken(l, p_date)) OR NOT isempty(hr.leave_taken(l, p_target_date)))
  ) THEN
    problem := '對象這天已有長假申請，不能調班。';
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
    WHEN own THEN CASE
      WHEN mine_x->>'kind' <> 'work' THEN '這天沒有上班，不能調出。'
      WHEN mine_y->>'kind' = 'work' THEN '改到的日子已有班，請選休假日。'
      WHEN mine_x->>'departmentId' <> mine_y->>'departmentId' THEN '這兩天屬於不同單位的班表，不能調班。' END
    WHEN theirs_y IS NULL OR theirs_x IS NULL THEN '對象這天沒有已生效的班表。'
    WHEN mine_x->>'kind' <> 'work' THEN '這天沒有上班，不能調出。'
    WHEN theirs_y->>'kind' <> 'work' THEN '對象這天沒有上班，不能換。'
    WHEN NOT apart AND hr.roster_day_content(mine_x) - 'shiftTypeVersionId' = hr.roster_day_content(theirs_x) - 'shiftTypeVersionId'
      THEN '對象當天和你同班別，不需調班。'
    WHEN apart AND theirs_x->>'kind' = 'work' THEN '對象在你的調班日已有班，只能選同一天互換。'
    WHEN apart AND mine_y->>'kind' = 'work' THEN '你在對象的日期已有班，只能選同一天互換。'
  END;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', '[]'::jsonb, 'changes', '[]'::jsonb, 'problem', problem);
  END IF;

  v_days := CASE WHEN own THEN jsonb_build_array(mine_x, mine_y) WHEN apart THEN jsonb_build_array(mine_x, theirs_x, mine_y, theirs_y)
    ELSE jsonb_build_array(mine_x, theirs_x) END;
  v_changes := hr.roster_swap_changes(v_days);
  -- A shift that has begun stays where it is, and none moves to hours already past.
  problem := CASE
    WHEN (mine_x->'segments'->0->>'start')::timestamptz <= statement_timestamp() THEN '這班已開始，不能調班。'
    WHEN NOT own AND (theirs_y->'segments'->0->>'start')::timestamptz <= statement_timestamp() THEN '對象這班已開始，不能換。'
    WHEN own AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_changes) AS c
      WHERE (c->'after'->'segments'->0->>'start')::timestamptz <= statement_timestamp()) THEN '改到的時間已過，不能調班。'
  END;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', v_days, 'changes', v_changes, 'problem', problem);
  END IF;
  mine_conflict := hr.roster_shift_conflict(p_employee, v_changes);
  their_conflict := hr.roster_shift_conflict(p_target, v_changes);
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
  ELSIF mine_conflict = 'leave' THEN
    problem := CASE WHEN own THEN '改到的時間已在請假期間內，不能調班。' ELSE '換到的班在你的請假期間內，不能調班。' END;
  ELSIF their_conflict = 'leave' THEN
    problem := '換到的班在對象的請假期間內，不能調班。';
  ELSIF mine_conflict = 'overtime' THEN
    problem := CASE WHEN own THEN '改到的時間和你的加班重疊，不能調班。' ELSE '換到的班和你的加班時間重疊，不能調班。' END;
  ELSIF their_conflict = 'overtime' THEN
    problem := '換到的班和對象的加班時間重疊，不能調班。';
  ELSIF hr.roster_case_overlap(v_changes) THEN
    problem := CASE WHEN own THEN '改到這天後會和前後一天的班重疊。' ELSE '交換後會和前後一天的班重疊。' END;
  END IF;
  RETURN jsonb_build_object('days', v_days, 'changes', v_changes, 'problem', problem);
END;
$function$;

RESET ROLE;
