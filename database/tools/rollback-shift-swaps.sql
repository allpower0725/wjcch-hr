-- Compensating script for 20261216120000_add_shift_swaps.
-- Run as the database owner in one transaction (psql -1), after the web version without 調班 is deployed again.
-- It deletes, without a copy: every 調班 case (hr.shift_swap with its cases, steps and events), the confirm steps and the
-- 同意/不同意 events on leave cases, and the 代班人 on leave requests (substitute_employee_id, substitute_days). Export them
-- first if they must be kept. Roster versions written by approved 調班 or 代班 stay effective; putting a roster back is a
-- separate, agreed list of changes.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- New versions written by approved cases stay as they are; only their link to the case goes.
ALTER TABLE hr.roster_version DROP COLUMN source_case_id;

-- 調班 content goes first, then the 調班 cases with their steps and events.
DROP TABLE hr.shift_swap;

-- Confirming steps go, with what was agreed or declined on them; the manager steps keep their positions, and the
-- functions put back take the first waiting step whatever its number.
DELETE FROM hr.approval_case_event WHERE case_id IN (SELECT case_id FROM hr.approval_case WHERE case_type = 'shift_swap');
DELETE FROM hr.approval_case_step WHERE case_id IN (SELECT case_id FROM hr.approval_case WHERE case_type = 'shift_swap');
DELETE FROM hr.approval_case WHERE case_type = 'shift_swap';
DELETE FROM hr.approval_case_event WHERE action IN ('confirm', 'decline');
DELETE FROM hr.approval_case_step WHERE action = 'confirm';

-- Leave keeps its requests; only the 代班人 goes.
UPDATE hr.leave_request SET substitute_employee_id = NULL, substitute_days = NULL
  WHERE substitute_employee_id IS NOT NULL;
DROP INDEX hr.ix_leave_request_substitute;
ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_substitute_self_check,
  DROP CONSTRAINT leave_request_substitute_days_check, DROP CONSTRAINT leave_request_substitute_shift_check,
  DROP COLUMN substitute_days;
ALTER TABLE hr.leave_request ADD CONSTRAINT leave_request_substitute_employee_id_check
  CHECK (substitute_employee_id IS NULL);

ALTER TABLE hr.approval_case_event DROP CONSTRAINT approval_case_event_action_check;
ALTER TABLE hr.approval_case_event ADD CONSTRAINT approval_case_event_action_check
  CHECK (action IN ('submit', 'withdraw', 'approve', 'return', 'reject', 'effective', 'notify'));
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_confirm_check;
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_status_check;
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_status_check
  CHECK (status IN ('waiting', 'approved', 'returned', 'rejected', 'notified'));
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_action_check;
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_action_check
  CHECK (action IN ('approve', 'notify', 'decide'));
ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check
  CHECK (case_type IN ('punch_correction', 'profile_change', 'leave'));

-- As in 20261210220000_add_punch_corrections.
DROP FUNCTION hr.approval_case_open(integer, text, bigint, bigint, integer);
CREATE FUNCTION hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  route record;
  new_case bigint;
BEGIN
  SELECT * INTO route FROM hr.approval_personal_route(p_employee, p_case_type);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = '尚未設定所屬單位，無法送出簽核。';
  END IF;
  INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, block_reason, previous_case_id,
    switch_id)
  VALUES (p_case_type, p_employee, route.department_id, route.initiator_role, route.reason, p_previous, p_switch)
  RETURNING case_id INTO new_case;
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action)
  SELECT new_case, s.ordinality, (s.step->>'employee_id')::integer,
    ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x), 'approve'
  FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step, ordinality);
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action)
  VALUES (new_case, jsonb_array_length(route.lower_steps) + 1, route.hospital_person, ARRAY[1], route.hospital_role,
    route.hospital_action);
  INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (new_case, p_employee, 'submit', p_switch);
  RETURN new_case;
END;
$$;
REVOKE ALL ON FUNCTION hr.approval_case_open(integer, text, bigint, bigint) FROM PUBLIC;
DO $revoke$
DECLARE
  principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.approval_case_open(integer, text, bigint, bigint) FROM %I', principal);
  END LOOP;
END;
$revoke$;

CREATE OR REPLACE FUNCTION hr.approval_case_review(p_actor integer, p_case bigint, p_action text, p_position integer,
  p_reason text, p_hospital_action text, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  a hr.approval_case%ROWTYPE;
  step hr.approval_case_step%ROWTYPE;
  terminal hr.approval_case_step%ROWTYPE;
  needs_choice boolean;
  combined boolean := false;
  last_approval boolean;
  note text := nullif(btrim(p_reason), '');
BEGIN
  SELECT * INTO a FROM hr.approval_case WHERE case_id = p_case FOR UPDATE;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404, '找不到簽核案件。'); END IF;
  IF a.status <> 'submitted' THEN RETURN hr.roster_approval_error(409, '案件已處理，請重新載入。'); END IF;

  IF p_action = 'withdraw' THEN
    IF a.employee_id IS DISTINCT FROM p_actor THEN RETURN hr.roster_approval_error(403, '只有申請人可以取回。'); END IF;
    IF EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve') THEN
      RETURN hr.roster_approval_error(409, '案件已有簽核動作，無法取回。');
    END IF;
    UPDATE hr.approval_case SET status = 'withdrawn', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (p_case, p_actor, 'withdraw', p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('approve', 'return', 'reject') THEN
    RETURN hr.roster_approval_error(400, '請檢查簽核動作。');
  END IF;

  SELECT * INTO step FROM hr.approval_case_step
  WHERE case_id = p_case AND action = 'approve' AND status = 'waiting' ORDER BY position LIMIT 1;
  IF NOT FOUND OR step.position IS DISTINCT FROM p_position THEN
    RETURN hr.roster_approval_error(409, '目前簽核關卡已變更。');
  END IF;
  IF step.employee_id IS DISTINCT FROM p_actor
    OR NOT hr.roster_approval_step_active(step.employee_id, step.department_ids, step.hospital_role) THEN
    RETURN hr.roster_approval_error(403, '目前身分不可執行此關簽核。');
  END IF;
  IF a.block_reason IS NOT NULL THEN RETURN hr.roster_approval_error(409, a.block_reason); END IF;

  IF p_action IN ('return', 'reject') THEN
    IF coalesce(char_length(note), 0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422, '請填寫處理原因，最多 500 字。');
    END IF;
    UPDATE hr.approval_case_step SET status = CASE WHEN p_action = 'return' THEN 'returned' ELSE 'rejected' END
    WHERE case_id = p_case AND position = step.position;
    UPDATE hr.approval_case SET status = CASE WHEN p_action = 'return' THEN 'returned' ELSE 'rejected' END,
      closed_at = statement_timestamp()
    WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, position, actor_id, action, reason, switch_id)
    VALUES (p_case, step.position, p_actor, p_action, note, p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;
  IF char_length(note) > 500 THEN RETURN hr.roster_approval_error(422, '簽核意見最多 500 字。'); END IF;

  needs_choice := hr.approval_case_needs_hospital_action(p_case, step.position);
  IF needs_choice THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve', 'notify') THEN
      RETURN hr.roster_approval_error(422, '請選擇院級知會或簽核。');
    END IF;
    SELECT * INTO STRICT terminal FROM hr.approval_case_step WHERE case_id = p_case AND action = 'decide';
    combined := p_hospital_action = 'approve' AND terminal.employee_id IS NOT DISTINCT FROM p_actor;
    IF combined AND NOT hr.roster_approval_step_active(terminal.employee_id, terminal.department_ids,
      terminal.hospital_role) THEN
      RETURN hr.roster_approval_error(409, '院級承接指派已失效，請由管理者處理。');
    END IF;
    last_approval := p_hospital_action = 'notify' OR combined;
  ELSE
    IF p_hospital_action IS NOT NULL THEN
      RETURN hr.roster_approval_error(422, '院級動作由院級前一關於核准時決定。');
    END IF;
    last_approval := NOT EXISTS (
      SELECT 1 FROM hr.approval_case_step WHERE case_id = p_case AND action IN ('approve', 'decide')
        AND status = 'waiting' AND position > step.position
    );
  END IF;

  UPDATE hr.approval_case_step SET status = 'approved' WHERE case_id = p_case AND position = step.position;
  IF needs_choice THEN
    UPDATE hr.approval_case_step SET action = p_hospital_action,
      status = CASE WHEN combined THEN 'approved' ELSE status END,
      department_ids = CASE WHEN combined THEN department_ids || step.department_ids ELSE department_ids END
    WHERE case_id = p_case AND position = terminal.position;
    IF p_hospital_action = 'approve' AND terminal.employee_id IS NULL THEN
      UPDATE hr.approval_case SET block_reason = '院級簽核人待分派，已列入管理者待處理。' WHERE case_id = p_case;
    END IF;
  END IF;
  INSERT INTO hr.approval_case_event(case_id, position, actor_id, action, reason, switch_id)
  VALUES (p_case, CASE WHEN combined THEN terminal.position ELSE step.position END, p_actor, 'approve', note, p_switch);

  IF last_approval THEN
    UPDATE hr.approval_case SET status = 'approved', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (p_case, p_actor, 'effective', p_switch);
    SELECT * INTO terminal FROM hr.approval_case_step WHERE case_id = p_case AND action = 'notify';
    IF FOUND THEN
      IF hr.roster_approval_step_active(terminal.employee_id, terminal.department_ids, terminal.hospital_role) THEN
        UPDATE hr.approval_case_step SET status = 'notified' WHERE case_id = p_case AND position = terminal.position;
        INSERT INTO hr.approval_case_event(case_id, position, actor_id, action, switch_id)
        VALUES (p_case, terminal.position, p_actor, 'notify', p_switch);
      ELSE
        UPDATE hr.approval_case SET block_reason = '院級知會待處理，案件已生效。' WHERE case_id = p_case;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('caseId', p_case::text, 'effective', last_approval);
END;
$$;

CREATE OR REPLACE FUNCTION hr.approval_case_view(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  a hr.approval_case%ROWTYPE;
  current_step hr.approval_case_step%ROWTYPE;
  current_active boolean := false;
  needs_choice boolean := false;
  reviewer boolean;
BEGIN
  SELECT * INTO a FROM hr.approval_case WHERE case_id = p_case;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF a.status = 'submitted' THEN
    SELECT * INTO current_step FROM hr.approval_case_step
    WHERE case_id = p_case AND action = 'approve' AND status = 'waiting' ORDER BY position LIMIT 1;
    IF FOUND THEN
      current_active := hr.roster_approval_step_active(current_step.employee_id, current_step.department_ids,
        current_step.hospital_role);
      needs_choice := hr.approval_case_needs_hospital_action(p_case, current_step.position);
    END IF;
  END IF;
  IF a.employee_id IS DISTINCT FROM p_actor AND NOT EXISTS (
    SELECT 1 FROM hr.approval_case_step AS s
    WHERE s.case_id = p_case AND s.employee_id = p_actor
      AND ((s.action IN ('approve', 'decide') AND (s.status <> 'waiting' OR s.position = current_step.position))
        OR (s.action = 'notify' AND s.status = 'notified'))
  ) THEN RETURN NULL; END IF;
  reviewer := current_active AND current_step.employee_id = p_actor AND a.block_reason IS NULL;

  RETURN jsonb_build_object(
    'caseId', a.case_id::text, 'type', a.case_type, 'status', a.status,
    'submittedAt', a.submitted_at, 'closedAt', a.closed_at,
    'applicant', (
      SELECT jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
        'unit', d.name)
      FROM hr.employee AS e CROSS JOIN hr.department AS d
      WHERE e.employee_id = a.employee_id AND d.department_id = a.department_id
    ),
    'initiatorRole', a.initiator_role,
    'blockReason', coalesce(a.block_reason, CASE WHEN current_step.position IS NOT NULL AND NOT current_active
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END),
    'position', current_step.position,
    'assignee', (SELECT e.name FROM hr.employee AS e WHERE e.employee_id = current_step.employee_id),
    'canReview', reviewer, 'canReturn', reviewer, 'canReject', reviewer,
    'needsHospitalAction', needs_choice,
    'hospitalRecipient', CASE WHEN needs_choice THEN (
      SELECT jsonb_build_object('employee', e.name, 'title', j.name)
      FROM hr.approval_case_step AS s JOIN hr.employee AS e ON e.employee_id = s.employee_id
      LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
      WHERE s.case_id = p_case AND s.action = 'decide'
    ) END,
    'canWithdraw', a.employee_id = p_actor AND a.status = 'submitted'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve'),
    'canResubmit', a.employee_id = p_actor AND a.status = 'returned'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE previous_case_id = p_case),
    'previousCaseId', a.previous_case_id::text,
    'steps', coalesce((
      SELECT jsonb_agg(jsonb_build_object('position', s.position, 'employee', e.name, 'title', j.name,
        'action', s.action, 'status', s.status, 'departmentIds', s.department_ids,
        'current', s.position IS NOT DISTINCT FROM current_step.position,
        'roles', (SELECT jsonb_agg(DISTINCT m.role) FROM hr.approval_active_assignments() AS m
          WHERE m.employee_id = s.employee_id AND m.department_id = ANY(s.department_ids)),
        'units', (SELECT jsonb_agg(d.name ORDER BY units.ordinality)
          FROM unnest(s.department_ids) WITH ORDINALITY AS units(id, ordinality)
          JOIN hr.department AS d ON d.department_id = units.id)) ORDER BY s.position)
      FROM hr.approval_case_step AS s LEFT JOIN hr.employee AS e ON e.employee_id = s.employee_id
      LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
      WHERE s.case_id = p_case
    ), '[]'),
    'events', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', ev.event_id::text, 'actor', e.name, 'actorId', ev.actor_id,
        'action', ev.action, 'at', ev.created_at, 'reason', ev.reason)
        || CASE WHEN o.employee_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('operatorId', o.employee_id,
          'operatedBy', o.name, 'operatorNo', o.employee_no) END ORDER BY ev.event_id)
      FROM hr.approval_case_event AS ev JOIN hr.employee AS e ON e.employee_id = ev.actor_id
      LEFT JOIN hr.admin_identity_switch AS w ON w.switch_id = ev.switch_id
      LEFT JOIN hr.employee AS o ON o.employee_id = w.operator_employee_id
      WHERE ev.case_id = p_case
    ), '[]')
  );
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_access(p_actor integer)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT EXISTS(SELECT 1 FROM hr.approval_active_assignments() AS a WHERE a.employee_id=p_actor)
    OR EXISTS(SELECT 1 FROM hr.roster_review_pending(p_actor,NULL))
    OR EXISTS(SELECT 1 FROM hr.roster_approval_step AS s
      WHERE s.employee_id=p_actor AND s.action='notify' AND s.status='notified')
    OR EXISTS(SELECT 1 FROM hr.approval_case_step AS s JOIN hr.approval_case AS c ON c.case_id=s.case_id
      WHERE s.employee_id=p_actor AND ((s.action='notify' AND s.status='notified')
        OR (c.status='submitted' AND s.action='approve' AND s.status='waiting' AND NOT EXISTS (
          SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id=s.case_id AND e.action='approve'
            AND e.status='waiting' AND e.position<s.position))))
$function$;

-- As in 20261211200000_add_leave_requests.
CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
  v_type text;
  outcome jsonb;
  problem jsonb;
BEGIN
  IF operation = 'approvalInbox' THEN
    v_type := p_request->>'type';
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change', 'leave') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = v_type AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action = 'approve' AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = v_type AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id)
          ELSE hr.profile_change_card(r.case_id) END ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = v_type
          GROUP BY ev.case_id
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
    IF v_type = 'leave' THEN
      -- 特休 approved by the last step is checked against the balance again: an opening balance lowered after the
      -- request was sent must not leave a negative balance, so the approval is undone and the case stays open.
      BEGIN
        outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
          p_request->>'reason', p_request->>'hospitalAction', p_switch);
        IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
          RETURN outcome;
        END IF;
        IF EXISTS (
          SELECT 1 FROM hr.leave_request AS l
          WHERE l.case_id = v_case AND l.leave_type = 'annual'
            AND coalesce((hr.annual_leave_balance(l.employee_id)->>'balanceMinutes')::integer, -1) < 0
        ) THEN
          RAISE EXCEPTION USING ERRCODE = 'P7103', MESSAGE = '特休餘額不足，請退回申請人。';
        END IF;
        RETURN outcome;
      EXCEPTION WHEN SQLSTATE 'P7103' THEN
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
$$;

CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('leave', jsonb_build_object('type', l.leave_type, 'startsAt', l.starts_at,
    'endsAt', l.ends_at, 'minutes', l.minutes, 'shifts', l.shifts, 'reason', l.reason, 'lateReason', l.late_reason,
    'annual', b.balance || jsonb_build_object('afterMinutes', CASE WHEN v.body->>'status' = 'submitted'
      THEN (b.balance->>'balanceMinutes')::integer - l.minutes END)))
  FROM hr.leave_request AS l
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, l.case_id) AS body) AS v
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$$;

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
BEGIN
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
      'applications', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text, 'type', l.leave_type, 'startsAt', l.starts_at,
          'endsAt', l.ends_at, 'minutes', l.minutes, 'status', a.status,
          'assignee', (
            SELECT n.name FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
            WHERE a.status = 'submitted' AND s.case_id = a.case_id AND s.action = 'approve' AND s.status = 'waiting'
            ORDER BY s.position LIMIT 1),
          'submittedAt', a.submitted_at, 'late', l.late_reason IS NOT NULL, 'blockReason', a.block_reason)
          ORDER BY l.starts_at DESC, a.case_id DESC)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_actor AND l.starts_at >= v_starts AND l.starts_at < v_ends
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
    IF operation = 'leaveQuote' THEN
      RETURN v_quote || jsonb_build_object('late', v_starts < statement_timestamp());
    END IF;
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
    -- whole-shift leave beside a correction cannot slip in together.
    PERFORM pg_advisory_xact_lock(7101, p_actor);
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
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'leave' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;

    BEGIN
      v_case := hr.approval_case_open(p_actor, 'leave', v_previous, p_switch);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason,
      late_reason)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late);
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('leaveWithdraw', 'leaveCase') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查請假申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'leaveWithdraw' THEN
      IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type = 'leave') THEN
        RETURN hr.roster_approval_error(404, '找不到這件請假申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    v_body := hr.leave_request_detail(p_actor, v_case);
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件請假申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查請假操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '請假資料格式有誤。');
END;
$$;

CREATE OR REPLACE FUNCTION hr.leave_request_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at, 'minutes', l.minutes,
    'late', l.late_reason IS NOT NULL, 'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.leave_request AS l ON l.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

DROP FUNCTION hr.shift_swap_request(integer, jsonb, bigint), hr.shift_swap_detail(integer, bigint),
  hr.shift_swap_card(bigint), hr.shift_swap_plan(integer, date, integer, date), hr.substitute_plan(integer, jsonb, integer),
  hr.roster_case_busy(integer[], date[], bigint), hr.roster_case_changes(bigint), hr.roster_swap_changes(jsonb),
  hr.roster_change_labels(jsonb), hr.roster_day_label(jsonb);
DROP FUNCTION hr.roster_case_apply(bigint, integer, jsonb), hr.roster_case_overlap(jsonb), hr.roster_day_content(jsonb),
  hr.roster_effective_day(integer, date);
-- As in 20261204165015_add_roster_unit_view and 20261211200000_add_leave_requests.
CREATE OR REPLACE FUNCTION hr.roster_workspace_draft(p_unit integer, p_month date, p_people jsonb)
 RETURNS TABLE(revision integer, days jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH versions AS (
    SELECT v.version_id,v.month_start,v.status FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.status IN ('draft','submitted','effective')
      AND v.month_start BETWEEN (p_month-interval '1 month')::date AND (p_month+interval '1 month')::date
  ), selected AS (
    SELECT DISTINCT ON (v.month_start,d.employee_id) v.version_id,d.employee_id,v.status
    FROM versions AS v JOIN hr.roster_day AS d USING(version_id)
    JOIN jsonb_array_elements(p_people) AS p(person) ON d.employee_id=(p.person->>'employeeId')::integer
    ORDER BY v.month_start,d.employee_id,CASE v.status WHEN 'effective' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END
  )
  SELECT coalesce((SELECT v.revision FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft'),0),
    coalesce((SELECT jsonb_agg(d.day||jsonb_build_object('effective',s.status='effective') ORDER BY d.day->>'date',s.employee_id)
      FROM selected AS s
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(s.version_id,s.employee_id)) AS d(day)
      WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7),'[]')
$function$;

CREATE OR REPLACE FUNCTION hr.admin_identity_switch_request(p_login bytea, p_switch bytea, p_request jsonb, p_due_day integer, p_hospital_only boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
    'leaveSubmit','leaveWithdraw');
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
  IF operation IN ('corrections','correctionRoute','correctionCase') THEN
    RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase') THEN
    RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('approvalInbox','approvalCase') THEN
    RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase') THEN
    RETURN hr.roster_approval_request(current_switch.target_employee_id,p_request,p_due_day);
  END IF;
  IF writes THEN
    IF p_request->>'switchId' IS DISTINCT FROM current_switch.switch_id::text THEN
      RETURN hr.roster_approval_error(409,'驗收身分已變更，請重新載入再操作。');
    END IF;
    IF operation IN ('correctionSubmit','correctionWithdraw') THEN
      RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('leaveSubmit','leaveWithdraw') THEN
      RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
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

DROP FUNCTION hr.case_month_hours(bigint), hr.employee_month_minutes(integer, date, bigint),
  hr.employee_month_spans(integer, date);

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261216120000_add_shift_swaps';
