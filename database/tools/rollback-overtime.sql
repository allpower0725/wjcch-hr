-- Compensating script for 20261224100000_add_overtime_requests.
-- Run as the database owner in one transaction (psql -1). First put back a web version without 加班. It drops the
-- overtime functions and tables, puts the two constraints back as they were and removes the journal row.
-- It stops while there is any overtime case or notification: decide what becomes of those records first.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $guard$
BEGIN
  LOCK TABLE hr.approval_case, hr.overtime_request, hr.overtime_correction, hr.email_notification IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM hr.approval_case WHERE case_type IN ('overtime', 'overtime_correction')) THEN
    RAISE EXCEPTION 'hr.approval_case holds overtime cases; export them and decide what becomes of them first';
  END IF;
  IF EXISTS (SELECT 1 FROM hr.email_notification WHERE kind IN ('overtime', 'overtime_correction')) THEN
    RAISE EXCEPTION 'hr.email_notification holds overtime notifications; export them and decide what becomes of them first';
  END IF;
END;
$guard$;

-- The replaced functions as they were.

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
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change', 'leave') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    v_kinds := CASE v_type WHEN 'leave' THEN ARRAY['leave', 'shift_swap', 'leave_cancel'] ELSE ARRAY[v_type] END;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id)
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
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE r.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(r.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(r.case_id)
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
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件補打卡申請。'));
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
    IF v_type = 'punch_correction' THEN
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

DROP FUNCTION hr.my_overtime_requests(bytea, jsonb);
DROP FUNCTION hr.overtime_request_request(integer, jsonb, bigint);
DROP FUNCTION hr.overtime_correction_request(integer, jsonb, bigint);
DROP FUNCTION hr.overtime_correction_detail(integer, bigint);
DROP FUNCTION hr.overtime_correction_card(bigint);
DROP FUNCTION hr.overtime_detail(integer, bigint);
DROP FUNCTION hr.overtime_card(bigint);
DROP FUNCTION hr.overtime_quote(integer, timestamptz, timestamptz, bigint);
DROP FUNCTION hr.overtime_usage(integer, date, integer);
DROP FUNCTION hr.overtime_start_date();
DROP FUNCTION hr.overtime_results(integer, date, date, bigint);
DROP FUNCTION hr.overtime_work_date(integer, timestamptz, timestamptz);
DROP TABLE hr.overtime_correction;
DROP TABLE hr.overtime_request;

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check CHECK (case_type = ANY (ARRAY[
  'punch_correction'::text, 'profile_change'::text, 'leave'::text, 'shift_swap'::text, 'leave_cancel'::text]));
ALTER TABLE hr.email_notification DROP CONSTRAINT email_notification_kind_check;
ALTER TABLE hr.email_notification ADD CONSTRAINT email_notification_kind_check CHECK (kind = ANY (ARRAY[
  'punch_correction'::text, 'leave'::text, 'shift_swap'::text, 'profile_change'::text, 'roster_approve'::text,
  'roster_send'::text, 'leave_confirm'::text, 'swap_confirm'::text, 'leave_cancel'::text, 'leave_cancel_confirm'::text]));

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261224100000_add_overtime_requests';
