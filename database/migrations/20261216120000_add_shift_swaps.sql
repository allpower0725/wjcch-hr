SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 調班 and 代班人: two colleagues exchange whole shifts, or a colleague covers a whole shift someone takes leave
-- from. The colleague agrees first, then the request climbs the applicant's route, and the last approval writes a new
-- effective roster version for every unit and month it touches; the version it replaces stays as superseded.
-- * The shared approval cases get the shift_swap type and a confirming step: always the first, held by the colleague,
--   never a manager step. Managers neither see nor handle a case while it waits there.
-- * Swaps live in hr.shift_swap; a substitute is the covering colleague of a leave in hr.leave_request. Both keep
--   the roster days they touch as they were when the request was sent, and approval applies them only while the
--   effective roster still matches.
-- * Roster days changed this way carry their case to the roster pages, and 主管簽核 shows each person's month hours
--   before and after the case.
-- * No row is written. Replaced functions keep everything they returned and did: hr.approval_case_open (now with an
--   optional confirmer), hr.approval_case_review, hr.approval_case_view, hr.approval_case_request,
--   hr.roster_review_access, hr.leave_request_request, hr.leave_request_detail, hr.leave_request_card,
--   hr.roster_workspace_draft and hr.admin_identity_switch_request.

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check
  CHECK (case_type IN ('punch_correction', 'profile_change', 'leave', 'shift_swap'));

-- The colleague's step comes first and always has them on it; agreeing and declining belong to it alone.
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_action_check;
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_action_check
  CHECK (action IN ('approve', 'notify', 'decide', 'confirm'));
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_status_check;
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_status_check
  CHECK (status IN ('waiting', 'approved', 'returned', 'rejected', 'notified', 'confirmed', 'declined'));
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_confirm_check
  CHECK (CASE WHEN action = 'confirm'
    THEN position = 1 AND employee_id IS NOT NULL AND status IN ('waiting', 'confirmed', 'declined')
    ELSE status NOT IN ('confirmed', 'declined') END);
ALTER TABLE hr.approval_case_event DROP CONSTRAINT approval_case_event_action_check;
ALTER TABLE hr.approval_case_event ADD CONSTRAINT approval_case_event_action_check
  CHECK (action IN ('submit', 'withdraw', 'approve', 'return', 'reject', 'effective', 'notify', 'confirm', 'decline'));

-- Opens a case on the applicant's current route: the steps below the hospital approve in order, and the hospital
-- step either approves (no step below it) or waits for the last step below it to decide. With a confirmer, the
-- colleague's step comes first and the route follows it; the colleague's unit is only shown, it adds no step.
DROP FUNCTION hr.approval_case_open(integer, text, bigint, bigint);
CREATE FUNCTION hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint,
  p_confirmer integer DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  route record;
  new_case bigint;
  confirm_unit integer;
  offset_by integer := 0;
BEGIN
  SELECT * INTO route FROM hr.approval_personal_route(p_employee, p_case_type);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = '尚未設定所屬單位，無法送出簽核。';
  END IF;
  IF p_confirmer IS NOT NULL THEN
    SELECT e.department_id INTO confirm_unit FROM hr.employee AS e WHERE e.employee_id = p_confirmer;
    IF confirm_unit IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = '對象同仁尚未設定所屬單位。';
    END IF;
    offset_by := 1;
  END IF;
  INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, block_reason, previous_case_id,
    switch_id)
  VALUES (p_case_type, p_employee, route.department_id, route.initiator_role, route.reason, p_previous, p_switch)
  RETURNING case_id INTO new_case;
  IF p_confirmer IS NOT NULL THEN
    INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action)
    VALUES (new_case, 1, p_confirmer, ARRAY[confirm_unit], 'confirm');
  END IF;
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action)
  SELECT new_case, s.ordinality + offset_by, (s.step->>'employee_id')::integer,
    ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x), 'approve'
  FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step, ordinality);
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action)
  VALUES (new_case, jsonb_array_length(route.lower_steps) + 1 + offset_by, route.hospital_person, ARRAY[1],
    route.hospital_role, route.hospital_action);
  INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (new_case, p_employee, 'submit', p_switch);
  RETURN new_case;
END;
$$;
REVOKE ALL ON FUNCTION hr.approval_case_open(integer, text, bigint, bigint, integer) FROM PUBLIC;

-- Withdraw, confirm, decline, approve, return or reject a shared case with the roster's rules: only the person on
-- the current step, while their assignment still holds; the last step below the hospital chooses whether the
-- hospital approves or is told, and approves for the hospital too when it is the same person. The colleague on a
-- confirming step agrees or declines (with a reason) before any manager acts, and declining ends the case. The
-- applicant withdraws only before anyone acted, agreeing included. The case row is locked, so a step sent twice at
-- once (LINE and a browser) takes effect once.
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
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
BEGIN
  SELECT * INTO a FROM hr.approval_case WHERE case_id = p_case FOR UPDATE;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404, '找不到簽核案件。'); END IF;
  IF a.status <> 'submitted' THEN RETURN hr.roster_approval_error(409, '案件已處理，請重新載入。'); END IF;

  IF p_action = 'withdraw' THEN
    IF a.employee_id IS DISTINCT FROM p_actor THEN RETURN hr.roster_approval_error(403, '只有申請人可以取回。'); END IF;
    IF EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action IN ('approve', 'confirm')) THEN
      RETURN hr.roster_approval_error(409, '案件已有簽核動作，無法取回。');
    END IF;
    UPDATE hr.approval_case SET status = 'withdrawn', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (p_case, p_actor, 'withdraw', p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;

  IF p_action IN ('confirm', 'decline') THEN
    SELECT * INTO step FROM hr.approval_case_step WHERE case_id = p_case AND action = 'confirm';
    IF NOT FOUND OR step.employee_id IS DISTINCT FROM p_actor THEN
      RETURN hr.roster_approval_error(403, '只有對象同仁可以確認。');
    END IF;
    IF step.status <> 'waiting' THEN RETURN hr.roster_approval_error(409, '案件已處理，請重新載入。'); END IF;
    IF step.position IS DISTINCT FROM p_position THEN RETURN hr.roster_approval_error(409, '目前簽核關卡已變更。'); END IF;
    IF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_actor AND employment_status = 'active') THEN
      RETURN hr.roster_approval_error(409, '對象同仁已不在職，請取回申請。');
    END IF;
    IF p_action = 'confirm' THEN
      UPDATE hr.approval_case_step SET status = 'confirmed' WHERE case_id = p_case AND position = step.position;
      INSERT INTO hr.approval_case_event(case_id, position, actor_id, action, switch_id)
      VALUES (p_case, step.position, p_actor, 'confirm', p_switch);
      RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
    END IF;
    note := nullif(btrim(p_reason, blank), '');
    IF coalesce(char_length(note), 0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422, '請填寫不同意的原因，最多 500 字。');
    END IF;
    UPDATE hr.approval_case_step SET status = 'declined' WHERE case_id = p_case AND position = step.position;
    UPDATE hr.approval_case SET status = 'rejected', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, position, actor_id, action, reason, switch_id)
    VALUES (p_case, step.position, p_actor, 'decline', note, p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('approve', 'return', 'reject') THEN
    RETURN hr.roster_approval_error(400, '請檢查簽核動作。');
  END IF;
  IF EXISTS (SELECT 1 FROM hr.approval_case_step WHERE case_id = p_case AND action = 'confirm' AND status = 'waiting') THEN
    RETURN hr.roster_approval_error(409, '對象同仁尚未確認。');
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

-- A shared case as the viewer may see it: the applicant, the colleague on its confirming step, each approver once
-- the case reached their step (or after they acted) and a notified recipient. While the colleague has not agreed,
-- the confirming step is the current one and no manager sees the case.
CREATE OR REPLACE FUNCTION hr.approval_case_view(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  a hr.approval_case%ROWTYPE;
  current_step hr.approval_case_step%ROWTYPE;
  current_active boolean := false;
  needs_choice boolean := false;
  reviewer boolean;
  confirmer boolean;
BEGIN
  SELECT * INTO a FROM hr.approval_case WHERE case_id = p_case;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF a.status = 'submitted' THEN
    SELECT * INTO current_step FROM hr.approval_case_step
    WHERE case_id = p_case AND action IN ('approve', 'confirm') AND status = 'waiting' ORDER BY position LIMIT 1;
    IF FOUND AND current_step.action = 'confirm' THEN
      current_active := EXISTS (SELECT 1 FROM hr.employee
        WHERE employee_id = current_step.employee_id AND employment_status = 'active');
    ELSIF FOUND THEN
      current_active := hr.roster_approval_step_active(current_step.employee_id, current_step.department_ids,
        current_step.hospital_role);
      needs_choice := hr.approval_case_needs_hospital_action(p_case, current_step.position);
    END IF;
  END IF;
  IF a.employee_id IS DISTINCT FROM p_actor AND NOT EXISTS (
    SELECT 1 FROM hr.approval_case_step AS s
    WHERE s.case_id = p_case AND s.employee_id = p_actor
      AND ((s.action IN ('approve', 'decide') AND (s.status <> 'waiting' OR s.position = current_step.position))
        OR (s.action = 'notify' AND s.status = 'notified')
        OR s.action = 'confirm')
  ) THEN RETURN NULL; END IF;
  reviewer := current_active AND current_step.action = 'approve' AND current_step.employee_id = p_actor
    AND a.block_reason IS NULL;
  confirmer := current_active AND current_step.action = 'confirm' AND current_step.employee_id = p_actor;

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
      THEN CASE WHEN current_step.action = 'confirm' THEN '對象同仁已不在職，請取回申請。'
        ELSE '目前關卡的簽核人已失效，需由管理者處理。' END END),
    'position', current_step.position,
    'assignee', (SELECT e.name FROM hr.employee AS e WHERE e.employee_id = current_step.employee_id),
    'canReview', reviewer, 'canReturn', reviewer, 'canReject', reviewer,
    'canConfirm', confirmer, 'canDecline', confirmer,
    'needsHospitalAction', needs_choice,
    'hospitalRecipient', CASE WHEN needs_choice THEN (
      SELECT jsonb_build_object('employee', e.name, 'title', j.name)
      FROM hr.approval_case_step AS s JOIN hr.employee AS e ON e.employee_id = s.employee_id
      LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
      WHERE s.case_id = p_case AND s.action = 'decide'
    ) END,
    'canWithdraw', a.employee_id = p_actor AND a.status = 'submitted'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action IN ('approve', 'confirm')),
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

-- The 主管簽核 entry: an active assignment, roster work, or a shared case waiting at the viewer's step with nothing
-- waiting before it. A confirming step is the colleague's, never a manager's, so it gives no entry, and a manager
-- behind it gets one only once the colleague agreed.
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
          SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id=s.case_id AND e.action IN ('approve','confirm')
            AND e.status='waiting' AND e.position<s.position))))
$function$;

-- 主管簽核 lists a case among a manager's waiting work only once nothing waits before their step, the colleague's
-- confirming step included. 請假 also lists 調班; the last approval of either makes the roster changes it carries,
-- and the approval is undone (the case stays open) when the roster can no longer take them.
CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
    v_kinds := CASE v_type WHEN 'leave' THEN ARRAY['leave', 'shift_swap'] ELSE ARRAY[v_type] END;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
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
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE r.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(r.case_id)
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
    IF v_type IN ('leave', 'shift_swap') THEN
      -- The approval that makes the case effective also makes its roster changes (a 調班, or the 代班人 taking the
      -- shift). 特休 is checked against the balance again: an opening balance lowered after the request was sent must
      -- not leave a negative balance. Either problem undoes the approval and the case stays open.
      BEGIN
        outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
          p_request->>'reason', p_request->>'hospitalAction', p_switch);
        IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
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
$$;


-- A version written by an approved 調班 or 代班 points back to its case; only effective versions are written that way.
ALTER TABLE hr.roster_version ADD COLUMN source_case_id bigint REFERENCES hr.approval_case(case_id);
ALTER TABLE hr.roster_version ADD CONSTRAINT roster_version_source_case_check
  CHECK (source_case_id IS NULL OR status IN ('effective', 'superseded'));
CREATE INDEX ix_roster_version_source_case ON hr.roster_version(source_case_id) WHERE source_case_id IS NOT NULL;

-- Someone's effective roster day as it stands: the version that took effect last among every unit, as 我的打卡紀錄
-- reads it, or NULL. Segment times are written in Taipei time with a fixed offset, so two snapshots of the same day
-- compare equal whatever the session's time zone.
CREATE FUNCTION hr.roster_effective_day(p_employee integer, p_date date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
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
$$;

-- What decides whether a roster day is still the one a request saw: everything but its version and notes.
CREATE FUNCTION hr.roster_day_content(p_day jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code', 'shiftTypeId', p_day->'shiftTypeId',
    'shiftTypeVersionId', p_day->'shiftTypeVersionId', 'segments', p_day->'segments')
$$;

-- Whether the changes would leave anyone with two shifts that meet: each person's days from the day before their
-- first change to the day after their last, the changed days as they would become, compared across dates.
CREATE FUNCTION hr.roster_case_overlap(p_changes jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH change AS (
    SELECT (c->>'employeeId')::integer AS employee_id, (c->>'date')::date AS work_date, c->'after' AS after
    FROM jsonb_array_elements(p_changes) AS c
  ), span AS (
    SELECT c.employee_id, min(c.work_date) - 1 AS first_day, max(c.work_date) + 1 AS last_day
    FROM change AS c GROUP BY c.employee_id
  ), segment AS (
    SELECT s.employee_id, g.day::date AS work_date, (part->>'start')::timestamptz AS starts_at,
      (part->>'end')::timestamptz AS ends_at
    FROM span AS s
    CROSS JOIN generate_series(s.first_day, s.last_day, interval '1 day') AS g(day)
    LEFT JOIN change AS c ON c.employee_id = s.employee_id AND c.work_date = g.day::date
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(
      CASE WHEN c.employee_id IS NULL THEN hr.roster_effective_day(s.employee_id, g.day::date) ELSE c.after END
        ->'segments', '[]'::jsonb)) AS part
  )
  SELECT EXISTS (
    SELECT 1 FROM segment AS a JOIN segment AS b ON b.employee_id = a.employee_id AND b.work_date > a.work_date
    WHERE a.starts_at < b.ends_at AND b.starts_at < a.ends_at
  )
$$;

-- Writes an approved case's changes as new effective versions: one for every unit and month whose effective version
-- holds a changed day, copied from that version with the changed days replaced; the version it replaces is kept as
-- superseded. Nothing is written, and P7104 says why, while someone involved has a roster still being edited or
-- approved that month, when a day is no longer what the request saw, or when the result would overlap.
CREATE FUNCTION hr.roster_case_apply(p_case bigint, p_actor integer, p_changes jsonb)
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
      UPDATE hr.roster_day SET day_kind = item->'after'->>'kind', shift_code = item->'after'->>'code',
        shift_type_id = (item->'after'->>'shiftTypeId')::bigint,
        shift_type_version_id = (item->'after'->>'shiftTypeVersionId')::bigint
      WHERE version_id = written AND employee_id = (item->>'employeeId')::integer AND work_date = (item->>'date')::date
      RETURNING roster_day_id INTO target;
      DELETE FROM hr.roster_shift_segment WHERE roster_day_id = target;
      IF item->'after'->>'shiftTypeVersionId' IS NULL THEN
        INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at)
        SELECT target, s.ordinality, (s.part->>'start')::timestamptz, (s.part->>'end')::timestamptz
        FROM jsonb_array_elements(item->'after'->'segments') WITH ORDINALITY AS s(part, ordinality);
      END IF;
    END LOOP;
  END LOOP;
END;
$$;


-- 調班 content: who asked for which date, the colleague and their date, and the days of both people on both dates as
-- they were when the request was sent (two snapshots when both dates are the same, four otherwise).
CREATE TABLE hr.shift_swap (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  work_date date NOT NULL,
  target_employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  target_date date NOT NULL,
  days jsonb NOT NULL CHECK (jsonb_typeof(days) = 'array'),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
  CHECK (target_employee_id <> employee_id)
);
CREATE INDEX ix_shift_swap_employee ON hr.shift_swap(employee_id, work_date);
CREATE INDEX ix_shift_swap_target ON hr.shift_swap(target_employee_id, target_date);
ALTER TABLE hr.shift_swap ENABLE ROW LEVEL SECURITY;

-- 代班人: a colleague who covers the one whole shift a leave takes, with both people's day as it was when sent.
ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_substitute_employee_id_check;
ALTER TABLE hr.leave_request ADD COLUMN substitute_days jsonb;
ALTER TABLE hr.leave_request ADD CONSTRAINT leave_request_substitute_self_check
  CHECK (substitute_employee_id <> employee_id);
ALTER TABLE hr.leave_request ADD CONSTRAINT leave_request_substitute_days_check
  CHECK ((substitute_employee_id IS NULL) = (substitute_days IS NULL));
ALTER TABLE hr.leave_request ADD CONSTRAINT leave_request_substitute_shift_check
  CHECK (substitute_employee_id IS NULL OR (jsonb_array_length(shifts) = 1 AND shifts->0->>'whole' = 'true'));
CREATE INDEX ix_leave_request_substitute ON hr.leave_request(substitute_employee_id)
  WHERE substitute_employee_id IS NOT NULL;

-- A roster day as the 請假/調班 page shows it: the shift and its first start and last end.
CREATE FUNCTION hr.roster_day_label(p_day jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_day) = 'object' THEN jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code',
    'name', p_day->'name', 'start', p_day->'segments'->0->'start', 'end', p_day->'segments'->-1->'end') END
$$;

-- Changes as the page lists them: whose day, which date, and the day before and after.
CREATE FUNCTION hr.roster_change_labels(p_changes jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', (x.item->>'employeeId')::integer, 'employee', e.name,
      'date', x.item->'date', 'before', hr.roster_day_label(x.item->'before'),
      'after', hr.roster_day_label(x.item->'after')) ORDER BY x.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(coalesce(p_changes, '[]'::jsonb)) WITH ORDINALITY AS x(item, ordinality)
  LEFT JOIN hr.employee AS e ON e.employee_id = (x.item->>'employeeId')::integer
$$;

-- A swap's changes from its snapshots: on each date the two people take each other's day.
CREATE FUNCTION hr.roster_swap_changes(p_days jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', theirs.day) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$$;

-- Whether a 調班 between p_employee on p_date and p_target on p_target_date can be asked for now, with the days it
-- takes and the changes it would make. The problem is the first rule the request breaks, or NULL.
CREATE FUNCTION hr.shift_swap_plan(p_employee integer, p_date date, p_target integer, p_target_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  apart boolean := p_date IS DISTINCT FROM p_target_date;
  mine_x jsonb;
  mine_y jsonb;
  theirs_x jsonb;
  theirs_y jsonb;
  v_days jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF p_date < today OR p_target_date < today THEN
    problem := '調班日期不能早於今天。';
  ELSIF p_target = p_employee THEN
    problem := '不能和自己調班。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_target AND employment_status = 'active') THEN
    problem := '找不到可調班的在職同仁。';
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
    WHEN theirs_y IS NULL OR theirs_x IS NULL THEN '對象這天沒有已生效的班表。'
    WHEN mine_x->>'kind' <> 'work' THEN '這天沒有上班，不能調出。'
    WHEN theirs_y->>'kind' <> 'work' THEN '對象這天沒有上班，不能換。'
    WHEN apart AND theirs_x->>'kind' = 'work' THEN '對象在你的調班日已有班，只能選同一天互換。'
    WHEN apart AND mine_y->>'kind' = 'work' THEN '你在對象的日期已有班，只能選同一天互換。'
  END;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', '[]'::jsonb, 'changes', '[]'::jsonb, 'problem', problem);
  END IF;

  v_days := CASE WHEN apart THEN jsonb_build_array(mine_x, theirs_x, mine_y, theirs_y)
    ELSE jsonb_build_array(mine_x, theirs_x) END;
  v_changes := hr.roster_swap_changes(v_days);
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
  ELSIF hr.roster_case_overlap(v_changes) THEN
    problem := '交換後會和前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('days', v_days, 'changes', v_changes, 'problem', problem);
END;
$$;

-- Whether p_substitute can cover p_employee's whole shift p_shift (one shift of hr.leave_quote), with both days and
-- the one change it would make: the substitute's day off becomes the applicant's shift.
CREATE FUNCTION hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_date date := (p_shift->>'date')::date;
  mine jsonb;
  theirs jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF v_date < today THEN
    problem := '代班的班次不能早於今天。';
  ELSIF p_substitute = p_employee THEN
    problem := '不能指定自己為代班人。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_substitute AND employment_status = 'active') THEN
    problem := '找不到可代班的在職同仁。';
  ELSE
    theirs := hr.roster_effective_day(p_substitute, v_date);
    problem := CASE WHEN theirs IS NULL THEN '代班人這天沒有已生效的班表。'
      WHEN theirs->>'kind' = 'work' THEN '代班人這天已有班，不能代班。' END;
  END IF;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('days', '[]'::jsonb, 'changes', '[]'::jsonb, 'problem', problem);
  END IF;
  mine := hr.roster_effective_day(p_employee, v_date);
  v_changes := jsonb_build_array(jsonb_build_object('employeeId', p_substitute, 'date', v_date, 'before', theirs,
    'after', mine));
  IF hr.roster_case_overlap(v_changes) THEN
    problem := '代班後會和代班人前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('days', jsonb_build_array(mine, theirs), 'changes', v_changes, 'problem', problem);
END;
$$;

-- Whether one of p_employees on one of p_dates is already in a 調班 or a leave with a 代班人 still being approved,
-- other than p_except. A swap holds both people on both dates; a substitute holds both people on the shift's date.
CREATE FUNCTION hr.roster_case_busy(p_employees integer[], p_dates date[], p_except bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (w.employee_id = ANY(p_employees) OR w.target_employee_id = ANY(p_employees))
      AND (w.work_date = ANY(p_dates) OR w.target_date = ANY(p_dates))
  ) OR EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE a.status = 'submitted' AND l.substitute_employee_id IS NOT NULL AND a.case_id IS DISTINCT FROM p_except
      AND (l.employee_id = ANY(p_employees) OR l.substitute_employee_id = ANY(p_employees))
      AND (l.shifts->0->>'date')::date = ANY(p_dates)
  )
$$;

-- The roster changes a case makes once approved: a swap's exchanged days, or the substitute taking the shift; none
-- for anything else.
CREATE FUNCTION hr.roster_case_changes(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(
    (SELECT hr.roster_swap_changes(w.days) FROM hr.shift_swap AS w WHERE w.case_id = p_case),
    (SELECT jsonb_build_array(jsonb_build_object('employeeId', l.substitute_employee_id,
        'date', l.substitute_days->1->'date', 'before', l.substitute_days->1, 'after', l.substitute_days->0))
      FROM hr.leave_request AS l WHERE l.case_id = p_case AND l.substitute_employee_id IS NOT NULL),
    '[]'::jsonb)
$$;

-- The scheduled work of one person in one month: the segments of their latest effective day on each date from the day
-- before the month to its last day, cut to the month in Taipei time, so a night shift counts in both months (as the
-- roster page's 月結時數 splits it).
CREATE FUNCTION hr.employee_month_spans(p_employee integer, p_month date)
RETURNS SETOF tstzrange LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT tstzrange(greatest(s.starts_at, w.lo), least(s.ends_at, w.hi))
  FROM (SELECT p_month::timestamp AT TIME ZONE 'Asia/Taipei' AS lo,
      (p_month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei' AS hi) AS w
  CROSS JOIN LATERAL (
    SELECT DISTINCT ON (d.work_date) d AS day
    FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = p_employee AND v.status = 'effective'
      AND d.work_date >= p_month - 1 AND d.work_date < p_month + interval '1 month'
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ) AS x
  CROSS JOIN LATERAL hr.roster_day_segments(x.day) AS s
  WHERE (x.day).day_kind = 'work' AND s.starts_at < w.hi AND s.ends_at > w.lo
$$;

-- One person's month in minutes: the scheduled work, and the approved leave within it other than p_except.
CREATE FUNCTION hr.employee_month_minutes(p_employee integer, p_month date, p_except bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH spans AS (SELECT s.span FROM hr.employee_month_spans(p_employee, p_month) AS s(span))
  SELECT jsonb_build_object(
    'workMinutes', (SELECT round(coalesce(sum(extract(epoch FROM upper(span) - lower(span))), 0) / 60) FROM spans)::integer,
    'leaveMinutes', (
      SELECT round(coalesce(sum(extract(epoch FROM upper(o.part) - lower(o.part))), 0) / 60)
      FROM hr.leave_request AS l
      JOIN hr.approval_case AS a ON a.case_id = l.case_id
      CROSS JOIN spans AS s
      CROSS JOIN LATERAL (SELECT s.span * tstzrange(l.starts_at, l.ends_at) AS part) AS o
      WHERE l.employee_id = p_employee AND a.status = 'approved' AND a.case_id IS DISTINCT FROM p_except
        AND NOT isempty(o.part)
    )::integer)
$$;

-- What a case does to each month of the people it touches, in minutes: the applicant's months its leave falls in, and
-- the months of every roster change (both months for a night shift across them). Scheduled work before and after
-- adds the changes; leave before is the approved leave other than this case, and after adds this case's leave within
-- the schedule. Once approved, the roster already holds the changes, so "after" is now and "before" takes them back.
CREATE FUNCTION hr.case_month_hours(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH c AS (
    SELECT a.employee_id AS applicant, a.status, l.starts_at, l.ends_at, hr.roster_case_changes(a.case_id) AS changes
    FROM hr.approval_case AS a LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
    WHERE a.case_id = p_case
  ), moves AS (
    SELECT (x.item->>'employeeId')::integer AS employee_id, side.sign,
      tstzrange((g.segment->>'start')::timestamptz, (g.segment->>'end')::timestamptz) AS span
    FROM c
    CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    CROSS JOIN LATERAL (VALUES (-1, x.item->'before'), (1, x.item->'after')) AS side(sign, day)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN side.day->>'kind' = 'work' THEN side.day->'segments' ELSE '[]'::jsonb END) AS g(segment)
  ), months AS (
    SELECT c.applicant AS employee_id, m.month::date AS month
    FROM c CROSS JOIN LATERAL generate_series(date_trunc('month', c.starts_at AT TIME ZONE 'Asia/Taipei'),
      date_trunc('month', (c.ends_at - interval '1 microsecond') AT TIME ZONE 'Asia/Taipei'), interval '1 month') AS m(month)
    WHERE c.starts_at IS NOT NULL
    UNION
    SELECT (x.item->>'employeeId')::integer, date_trunc('month', (x.item->>'date')::date)::date
    FROM c CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    UNION
    SELECT mv.employee_id, date_trunc('month', edge.moment AT TIME ZONE 'Asia/Taipei')::date
    FROM moves AS mv CROSS JOIN LATERAL (VALUES (lower(mv.span)), (upper(mv.span) - interval '1 microsecond')) AS edge(moment)
  ), figures AS (
    SELECT m.employee_id, m.month, hr.employee_month_minutes(m.employee_id, m.month, p_case) AS now,
      (SELECT round(coalesce(sum(mv.sign * extract(epoch FROM upper(cut.part) - lower(cut.part))), 0) / 60)
        FROM moves AS mv
        CROSS JOIN LATERAL (SELECT mv.span * tstzrange(m.month::timestamp AT TIME ZONE 'Asia/Taipei',
          (m.month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei') AS part) AS cut
        WHERE mv.employee_id = m.employee_id AND NOT isempty(cut.part))::integer AS change,
      (SELECT round(coalesce(sum(extract(epoch FROM upper(o.part) - lower(o.part))), 0) / 60)
        FROM c CROSS JOIN hr.employee_month_spans(m.employee_id, m.month) AS s(span)
        CROSS JOIN LATERAL (SELECT s.span * tstzrange(c.starts_at, c.ends_at) AS part) AS o
        WHERE m.employee_id = c.applicant AND c.starts_at IS NOT NULL AND NOT isempty(o.part))::integer AS leave
    FROM months AS m
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', f.employee_id, 'employee', e.name,
      'month', to_char(f.month, 'YYYY-MM'),
      'scheduledBefore', CASE WHEN c.status = 'approved' THEN n.work - f.change ELSE n.work END,
      'scheduledAfter', CASE WHEN c.status = 'approved' THEN n.work ELSE n.work + f.change END,
      'leaveBefore', n.leave, 'leaveAfter', n.leave + f.leave)
    ORDER BY f.employee_id <> c.applicant, f.employee_id, f.month), '[]'::jsonb)
  FROM figures AS f
  CROSS JOIN c
  JOIN hr.employee AS e ON e.employee_id = f.employee_id
  CROSS JOIN LATERAL (SELECT (f.now->>'workMinutes')::integer AS work, (f.now->>'leaveMinutes')::integer AS leave) AS n
$$;

-- One 調班 as p_actor may see it: the shared case view plus the dates, the colleague, the reason and the changes, and
-- for the managers on its route what it does to each person's month.
CREATE FUNCTION hr.shift_swap_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('swap', jsonb_build_object('date', w.work_date, 'targetDate', w.target_date,
    'target', jsonb_build_object('employeeId', t.employee_id, 'name', t.name, 'unit', d.name), 'reason', w.reason,
    'changes', hr.roster_change_labels(hr.roster_swap_changes(w.days))),
    'hours', CASE WHEN EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = w.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) THEN hr.case_month_hours(w.case_id) END)
  FROM hr.shift_swap AS w
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, w.case_id) AS body) AS v
  JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
  LEFT JOIN hr.department AS d ON d.department_id = t.department_id
  WHERE w.case_id = p_case AND v.body IS NOT NULL
$$;

-- One 調班 as a card in 主管簽核.
CREATE FUNCTION hr.shift_swap_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', 'swap', 'caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no,
    'unit', d.name, 'date', w.work_date, 'targetDate', w.target_date, 'target', t.name, 'submittedAt', a.submitted_at,
    'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.shift_swap AS w ON w.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT x.position, x.employee_id, x.department_ids, x.hospital_role FROM hr.approval_case_step AS x
    WHERE a.status = 'submitted' AND x.case_id = a.case_id AND x.action = 'approve' AND x.status = 'waiting'
    ORDER BY x.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

-- One leave request as a card in 主管簽核, now with its kind and 代班人.
CREATE OR REPLACE FUNCTION hr.leave_request_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', 'leave', 'caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no,
    'unit', d.name, 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at, 'minutes', l.minutes,
    'late', l.late_reason IS NOT NULL, 'substitute', c.name, 'submittedAt', a.submitted_at, 'closedAt', a.closed_at,
    'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.leave_request AS l ON l.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN hr.employee AS c ON c.employee_id = l.substitute_employee_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

-- One leave request as p_actor may see it: the shared case view plus what was asked, or NULL. 特休 also shows the
-- applicant's balance now and, while the case is open, the balance left once it is approved. A 代班人 who is neither
-- the applicant nor on a manager step sees the dates, the shift and the route, not the type, the reasons or 特休. The
-- managers on the route also see what the leave does to each person's month.
CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('leave', jsonb_build_object(
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
    'minutes', l.minutes, 'shifts', l.shifts, 'reason', CASE WHEN NOT h.hidden THEN l.reason END,
    'lateReason', CASE WHEN NOT h.hidden THEN l.late_reason END,
    'annual', CASE WHEN NOT h.hidden THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'substitute', CASE WHEN l.substitute_employee_id IS NOT NULL THEN jsonb_build_object('employeeId', c.employee_id,
      'name', c.name, 'unit', cd.name, 'changes', hr.roster_change_labels(hr.roster_case_changes(l.case_id))) END),
    'hours', CASE WHEN h.managing THEN hr.case_month_hours(l.case_id) END)
  FROM hr.leave_request AS l
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, l.case_id) AS body) AS v
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = l.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) AS managing
  ) AS r
  CROSS JOIN LATERAL (
    SELECT r.managing,
      coalesce(l.substitute_employee_id = p_actor, false) AND l.employee_id <> p_actor AND NOT r.managing AS hidden
  ) AS h
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  LEFT JOIN hr.employee AS c ON c.employee_id = l.substitute_employee_id
  LEFT JOIN hr.department AS cd ON cd.department_id = c.department_id
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$$;

-- What an employee does for 調班 and 代班 on the 請假/調班 page: find colleagues for a date, the dates a colleague can
-- swap, preview and send a swap (again after a return), and agree or decline when a colleague asked them. p_switch is
-- the identity switch an administrator acts through.
CREATE FUNCTION hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint)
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
    -- Colleagues with an effective roster that day (a day off, to cover a shift), without their rosters.
    RETURN jsonb_build_object('people', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
        ORDER BY d.name, e.employee_no)
      FROM (
        SELECT DISTINCT ON (r.employee_id) r.employee_id, r.day_kind
        FROM hr.roster_day AS r JOIN hr.roster_version AS v ON v.version_id = r.version_id
        WHERE r.work_date = v_date AND v.status = 'effective'
        ORDER BY r.employee_id, v.effective_at DESC, v.version_id DESC
      ) AS r
      JOIN hr.employee AS e ON e.employee_id = r.employee_id
      LEFT JOIN hr.department AS d ON d.department_id = e.department_id
      WHERE e.employment_status = 'active' AND e.employee_id <> p_actor
        AND (v_purpose = 'swap' OR r.day_kind = 'off')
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

-- What an employee does on the 請假/調班 page: list a month with their swaps and what waits for their confirmation, see
-- the hours a leave would take (and whether a 代班人 can cover it), preview the route, send a leave (again after a
-- return), withdraw one before anyone acted, and open one. 調班 actions go to hr.shift_swap_request. p_switch is the
-- identity switch an administrator acts through, recorded on the case and its events.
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



-- Each roster day says whether it comes from an effective version; an effective day that an approved 調班 or 代班
-- changed also says which case (the latest one when several did), the people it concerned and the managers who
-- approved it, so the roster pages can mark it and open the case. The rest is as in 20261204165015.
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
  ), sources AS (
    SELECT DISTINCT ON (t.employee_id,t.work_date) t.employee_id,t.work_date,jsonb_build_object(
      'caseId',t.case_id::text,'kind',t.kind,'people',t.people,
      'reviewers',coalesce((SELECT jsonb_agg(s.employee_id ORDER BY s.position) FROM hr.approval_case_step AS s
        WHERE s.case_id=t.case_id AND s.status IN ('approved','notified') AND s.employee_id IS NOT NULL),'[]'::jsonb)
    ) AS source
    FROM (
      SELECT a.case_id,a.closed_at,'swap'::text AS kind,jsonb_build_array(w.employee_id,w.target_employee_id) AS people,
        p.employee_id,d.work_date
      FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id=w.case_id
      CROSS JOIN LATERAL (VALUES (w.employee_id),(w.target_employee_id)) AS p(employee_id)
      CROSS JOIN LATERAL (VALUES (w.work_date),(w.target_date)) AS d(work_date)
      WHERE a.status='approved'
      UNION ALL
      SELECT a.case_id,a.closed_at,'substitute',jsonb_build_array(l.employee_id,l.substitute_employee_id),
        l.substitute_employee_id,(l.shifts->0->>'date')::date
      FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
      WHERE a.status='approved' AND l.substitute_employee_id IS NOT NULL
    ) AS t
    JOIN jsonb_array_elements(p_people) AS q(person) ON t.employee_id=(q.person->>'employeeId')::integer
    WHERE t.work_date>=p_month-7 AND t.work_date<(p_month+interval '1 month')::date+7
    ORDER BY t.employee_id,t.work_date,t.closed_at DESC,t.case_id DESC
  )
  SELECT coalesce((SELECT v.revision FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft'),0),
    coalesce((SELECT jsonb_agg(d.day||jsonb_build_object('effective',s.status='effective')
        ||CASE WHEN s.status='effective' AND src.source IS NOT NULL THEN jsonb_build_object('source',src.source)
          ELSE '{}'::jsonb END
        ORDER BY d.day->>'date',s.employee_id)
      FROM selected AS s
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(s.version_id,s.employee_id)) AS d(day)
      LEFT JOIN sources AS src ON src.employee_id=s.employee_id AND src.work_date=(d.day->>'date')::date
      WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7),'[]')
$function$;

-- The identity switch also finds colleagues and dates for 調班, previews it, and sends, agrees to or declines one as
-- the target while recording the switch; everything else is as in 20261211200000.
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
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline');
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
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase','swapPeople','swapDates','swapQuote') THEN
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
    IF operation IN ('leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline') THEN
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

-- Only the web server reaches the new table, through the SECURITY DEFINER entries of 請假/調班 and 主管簽核; the
-- functions it calls are not reachable on their own.
DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.shift_swap',
    'FUNCTION hr.approval_case_open(integer, text, bigint, bigint, integer)',
    'FUNCTION hr.roster_effective_day(integer, date)',
    'FUNCTION hr.roster_day_content(jsonb)',
    'FUNCTION hr.roster_case_overlap(jsonb)',
    'FUNCTION hr.roster_case_apply(bigint, integer, jsonb)',
    'FUNCTION hr.roster_day_label(jsonb)',
    'FUNCTION hr.roster_change_labels(jsonb)',
    'FUNCTION hr.roster_swap_changes(jsonb)',
    'FUNCTION hr.shift_swap_plan(integer, date, integer, date)',
    'FUNCTION hr.substitute_plan(integer, jsonb, integer)',
    'FUNCTION hr.roster_case_busy(integer[], date[], bigint)',
    'FUNCTION hr.roster_case_changes(bigint)',
    'FUNCTION hr.employee_month_spans(integer, date)',
    'FUNCTION hr.employee_month_minutes(integer, date, bigint)',
    'FUNCTION hr.case_month_hours(bigint)',
    'FUNCTION hr.shift_swap_detail(integer, bigint)',
    'FUNCTION hr.shift_swap_card(bigint)',
    'FUNCTION hr.shift_swap_request(integer, jsonb, bigint)'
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
