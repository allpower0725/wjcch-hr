SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- What the test of 請假/調班 found: requests that could go no further, and shifts that ended up on leave or overtime.
-- * 取消申請: the applicant closes a returned request of any kind for good (status dropped, event cancel).
-- * Leave and 銷假 returned to the applicant can be sent again for 30 days, as early as they began before.
-- * A 代班人 or 調班 colleague who declines sends the request back instead of ending it.
-- * A request whose manager no longer holds the post can be withdrawn even after an earlier approval.
-- * 調班, 代班 and 全單位排班 put no shift inside a leave; 調班 and 代班 none over overtime; and neither leave nor overtime
--   is taken where a 調班 or 代班 still being decided would bring a shift.
-- * A shift that has begun is not swapped, and none moves to hours already past.
-- * The last approval is refused when whoever takes the shift has left or is on 留職停薪.
-- * Three functions are new and nineteen change; leave_cancel_plan takes one more parameter, so it is made anew with the
--   same grants. No existing row is written.

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_status_check,
  ADD CONSTRAINT approval_case_status_check CHECK (status = ANY (ARRAY['submitted', 'approved', 'returned', 'rejected', 'withdrawn', 'dropped'])
    OR (status = 'cancelled' AND case_type = 'leave'));
ALTER TABLE hr.approval_case_event DROP CONSTRAINT approval_case_event_action_check,
  ADD CONSTRAINT approval_case_event_action_check CHECK (action = ANY (ARRAY['submit', 'withdraw', 'approve', 'return', 'reject', 'effective', 'notify', 'confirm', 'decline', 'cancel']));

CREATE FUNCTION hr.approval_case_stalled(p_case bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- Whether a case waits for a manager nobody can stand in for: the step's person no longer holds the post, or there was
  -- none to begin with.
  SELECT EXISTS (
    SELECT 1 FROM hr.approval_case AS a CROSS JOIN LATERAL (
      SELECT s.* FROM hr.approval_case_step AS s
      WHERE s.case_id = a.case_id AND s.action IN ('approve', 'confirm') AND s.status = 'waiting' ORDER BY s.position LIMIT 1
    ) AS w
    WHERE a.case_id = p_case AND a.status = 'submitted' AND (a.block_reason IS NOT NULL
      OR w.action = 'approve' AND NOT hr.roster_approval_step_active(w.employee_id, w.department_ids, w.hospital_role))
  )
$function$;

CREATE FUNCTION hr.roster_shift_conflict(p_employee integer, p_changes jsonb)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- What stands in the way of the shifts these changes give this person: leave by the shift that runs across the time
  -- (長假 is told apart by its days, before the shifts are looked at), or overtime at the time.
  WITH part AS (
    SELECT (s->>'start')::timestamptz AS starts_at, (s->>'end')::timestamptz AS ends_at
    FROM jsonb_array_elements(p_changes) AS c CROSS JOIN LATERAL jsonb_array_elements(c->'after'->'segments') AS s
    WHERE (c->>'employeeId')::integer = p_employee
  )
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM part AS p JOIN hr.leave_request AS l ON l.employee_id = p_employee AND NOT l.by_day
        AND l.starts_at < p.ends_at AND l.ends_at > p.starts_at
      JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')) THEN 'leave'
    WHEN EXISTS (
      SELECT 1 FROM part AS p JOIN hr.overtime_request AS o ON o.employee_id = p_employee
        AND o.starts_at < p.ends_at AND o.ends_at > p.starts_at
      JOIN hr.approval_case AS a ON a.case_id = o.case_id AND a.status IN ('submitted', 'approved')) THEN 'overtime'
  END
$function$;

CREATE FUNCTION hr.roster_case_incoming(p_employee integer, p_starts timestamp with time zone, p_ends timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- Whether a 調班 or 代班 still being decided would give this person a shift at the time.
  SELECT EXISTS (
    SELECT 1 FROM hr.approval_case AS a
    CROSS JOIN LATERAL jsonb_array_elements(hr.roster_case_changes(a.case_id)) AS c
    CROSS JOIN LATERAL jsonb_array_elements(c->'after'->'segments') AS s
    WHERE a.status = 'submitted' AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
      AND (c->>'employeeId')::integer = p_employee
      AND (s->>'start')::timestamptz < p_ends AND (s->>'end')::timestamptz > p_starts
  )
$function$;

CREATE OR REPLACE FUNCTION hr.approval_case_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
  -- 取消申請: the applicant drops a returned case instead of sending it again. Sending it again takes the same locks, so a
  -- case is never both.
  IF p_action = 'drop' AND EXISTS (SELECT 1 FROM hr.approval_case WHERE case_id = p_case AND status = 'returned') THEN
    PERFORM pg_advisory_xact_lock(7101, p_actor);
    PERFORM pg_advisory_xact_lock(7102, p_actor);
  END IF;
  SELECT * INTO a FROM hr.approval_case WHERE case_id = p_case FOR UPDATE;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404, '找不到簽核案件。'); END IF;
  IF p_action = 'drop' THEN
    IF a.employee_id IS DISTINCT FROM p_actor THEN RETURN hr.roster_approval_error(403, '只有申請人可以取消申請。'); END IF;
    IF a.status <> 'returned' OR EXISTS (SELECT 1 FROM hr.approval_case WHERE previous_case_id = p_case) THEN
      RETURN hr.roster_approval_error(409, '案件已處理，請重新載入。');
    END IF;
    UPDATE hr.approval_case SET status = 'dropped', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (p_case, p_actor, 'cancel', p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;
  IF a.status <> 'submitted' THEN RETURN hr.roster_approval_error(409, '案件已處理，請重新載入。'); END IF;

  IF p_action = 'withdraw' THEN
    IF a.employee_id IS DISTINCT FROM p_actor THEN RETURN hr.roster_approval_error(403, '只有申請人可以取回。'); END IF;
    -- An approval closes the way back, unless nobody is left who can act on the case.
    IF EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve')
      AND NOT hr.approval_case_stalled(p_case) THEN
      RETURN hr.roster_approval_error(409, '案件已有簽核動作，無法取回。');
    END IF;
    UPDATE hr.approval_case SET status = 'withdrawn', closed_at = statement_timestamp() WHERE case_id = p_case;
    INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (p_case, p_actor, 'withdraw', p_switch);
    RETURN jsonb_build_object('caseId', p_case::text, 'effective', false);
  END IF;

  IF p_action IN ('confirm', 'decline') THEN
    SELECT * INTO step FROM hr.approval_case_step WHERE case_id = p_case AND action = 'confirm' AND employee_id = p_actor;
    IF NOT FOUND THEN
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
    -- The case goes back to the applicant, who can ask someone else and send it again.
    UPDATE hr.approval_case SET status = 'returned', closed_at = statement_timestamp() WHERE case_id = p_case;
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
      RETURN hr.roster_approval_error(409, '院級承接指派已失效，請退回申請人。');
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
      UPDATE hr.approval_case SET block_reason = '院級簽核人待分派，請申請人取回，指派後再重新送出。' WHERE case_id = p_case;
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
$function$;

CREATE OR REPLACE FUNCTION hr.approval_case_view(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  a hr.approval_case%ROWTYPE;
  current_step hr.approval_case_step%ROWTYPE;
  own hr.approval_case_step%ROWTYPE;
  confirming boolean := false;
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
      -- Every colleague on a confirming step answers at once, and the case waits for all of them.
      confirming := true;
      current_active := NOT EXISTS (
        SELECT 1 FROM hr.approval_case_step AS s JOIN hr.employee AS e ON e.employee_id = s.employee_id
        WHERE s.case_id = p_case AND s.action = 'confirm' AND s.status = 'waiting' AND e.employment_status <> 'active');
      SELECT * INTO own FROM hr.approval_case_step
      WHERE case_id = p_case AND action = 'confirm' AND status = 'waiting' AND employee_id = p_actor;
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
  confirmer := own.position IS NOT NULL
    AND EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_actor AND employment_status = 'active');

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
        WHEN a.employee_id = p_actor THEN '簽核人已失效，請取回後重新送出。'
        ELSE '簽核人已失效，請申請人取回後重新送出。' END END),
    'position', coalesce(own.position, current_step.position),
    'assignee', CASE WHEN confirming THEN (
        SELECT string_agg(e.name, '、' ORDER BY s.position)
        FROM hr.approval_case_step AS s JOIN hr.employee AS e ON e.employee_id = s.employee_id
        WHERE s.case_id = p_case AND s.action = 'confirm' AND s.status = 'waiting')
      ELSE (SELECT e.name FROM hr.employee AS e WHERE e.employee_id = current_step.employee_id) END,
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
      AND (NOT EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve')
        OR hr.approval_case_stalled(p_case)),
    'canResubmit', a.employee_id = p_actor AND a.status = 'returned'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE previous_case_id = p_case),
    -- 取消申請 has no time limit, while sending it again can have one.
    'canDrop', a.employee_id = p_actor AND a.status = 'returned'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE previous_case_id = p_case),
    'previousCaseId', a.previous_case_id::text,
    'steps', coalesce((
      SELECT jsonb_agg(jsonb_build_object('position', s.position, 'employee', e.name, 'title', j.name,
        'action', s.action, 'status', s.status, 'departmentIds', s.department_ids,
        'current', CASE WHEN confirming THEN s.action = 'confirm' AND s.status = 'waiting'
          ELSE s.position IS NOT DISTINCT FROM current_step.position END,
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
$function$;

CREATE OR REPLACE FUNCTION hr.approval_updates(p_employee integer, p_since timestamp with time zone)
 RETURNS TABLE(event_key text, recipient_id integer, page text, case_id bigint, happened_at timestamp with time zone, applicant text, unit text, submitted_at timestamp with time zone, item jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH since AS (
    -- Nothing from before the notices began.
    SELECT greatest(p_since, TIMESTAMPTZ '2026-12-23 20:40:00+08') AS at
  ), cases AS (
    SELECT DISTINCT ON (a.case_id) a.case_id, a.case_type, a.employee_id, a.department_id, a.submitted_at,
      e.event_id, e.action, e.actor_id, e.created_at, e.reason
    FROM hr.approval_case AS a JOIN hr.approval_case_event AS e ON e.case_id = a.case_id
    WHERE (p_employee IS NULL OR a.employee_id = p_employee) AND e.created_at > (SELECT s.at FROM since AS s)
      AND e.action IN ('confirm', 'decline', 'approve', 'return', 'reject', 'effective')
      AND a.status NOT IN ('withdrawn', 'cancelled', 'dropped')
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
    ORDER BY a.case_id, e.event_id DESC
  ), case_updates AS (
    SELECT format('progress:case:%s:%s', c.case_id, c.event_id) AS event_key, c.employee_id AS recipient_id,
      CASE c.case_type WHEN 'punch_correction' THEN 'corrections' WHEN 'overtime_correction' THEN 'corrections'
        WHEN 'overtime' THEN 'overtime' WHEN 'profile_change' THEN 'profile' ELSE 'leave' END AS page,
      c.case_type AS kind, c.case_id, c.department_id, c.submitted_at, c.created_at,
      CASE c.action WHEN 'confirm' THEN 'confirmed' WHEN 'decline' THEN 'declined' WHEN 'approve' THEN 'progress'
        WHEN 'return' THEN 'returned' WHEN 'reject' THEN 'rejected' ELSE 'approved' END AS state,
      CASE WHEN c.action = 'approve' THEN (SELECT count(*) FROM hr.approval_case_event AS e
        WHERE e.case_id = c.case_id AND e.action = 'approve') END AS step,
      CASE WHEN c.action IN ('confirm', 'approve') THEN (
        SELECT p.name FROM hr.approval_case_step AS s JOIN hr.employee AS p ON p.employee_id = s.employee_id
        WHERE s.case_id = c.case_id AND s.status = 'waiting' AND s.action IN ('confirm', 'approve')
        ORDER BY s.position LIMIT 1) END AS next,
      CASE WHEN c.action IN ('decline', 'return', 'reject') THEN c.reason END AS reason,
      CASE c.case_type WHEN 'punch_correction' THEN format('/corrections?case=%s', c.case_id)
        WHEN 'overtime_correction' THEN format('/corrections?case=%s', c.case_id)
        WHEN 'overtime' THEN format('/overtime?case=%s', c.case_id) WHEN 'profile_change' THEN '/profile'
        ELSE format('/leave?case=%s', c.case_id) END AS path,
      -- What the cards of 主管簽核 show, without who and when.
      coalesce(CASE c.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(c.case_id)
          WHEN 'leave' THEN hr.leave_request_card(c.case_id) WHEN 'leave_cancel' THEN hr.leave_cancel_card(c.case_id)
          WHEN 'shift_swap' THEN hr.shift_swap_card(c.case_id) WHEN 'overtime' THEN hr.overtime_card(c.case_id)
          ELSE hr.profile_change_card(c.case_id) END
        - ARRAY['caseId', 'applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason'],
        '{}'::jsonb) AS details
    FROM cases AS c WHERE c.actor_id <> c.employee_id
  ), units AS (
    -- A unit's roster, for the manager who sent it.
    SELECT DISTINCT ON (a.case_id) a.case_id, a.submitted_by, a.submitted_at, v.department_id, v.month_start,
      e.event_id, e.action, e.actor_id, e.created_at, e.reason
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v ON v.version_id = a.version_id
    JOIN hr.roster_approval_event AS e ON e.case_id = a.case_id
    WHERE (p_employee IS NULL OR a.submitted_by = p_employee) AND e.created_at > (SELECT s.at FROM since AS s)
      AND e.action IN ('approve', 'return', 'reject', 'effective') AND v.status NOT IN ('draft', 'withdrawn')
      AND (v.status NOT IN ('returned', 'rejected') OR NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case AS n JOIN hr.roster_version AS w ON w.version_id = n.version_id
        WHERE n.case_id > a.case_id AND w.department_id = v.department_id AND w.month_start = v.month_start
          AND w.status <> 'withdrawn'))
    ORDER BY a.case_id, e.event_id DESC
  ), unit_updates AS (
    SELECT format('progress:roster:%s:%s', u.case_id, u.event_id), u.submitted_by, 'approvals', 'roster_unit', u.case_id,
      u.department_id, u.submitted_at, u.created_at,
      CASE u.action WHEN 'approve' THEN 'progress' WHEN 'return' THEN 'returned' WHEN 'reject' THEN 'rejected'
        ELSE 'effective' END,
      CASE WHEN u.action = 'approve' THEN (SELECT count(*) FROM hr.roster_approval_event AS e
        WHERE e.case_id = u.case_id AND e.action = 'approve') END,
      CASE WHEN u.action = 'approve' THEN (
        SELECT p.name FROM hr.roster_approval_step AS s JOIN hr.employee AS p ON p.employee_id = s.employee_id
        WHERE s.case_id = u.case_id AND s.status = 'waiting' AND s.action = 'approve' ORDER BY s.position LIMIT 1) END,
      CASE WHEN u.action IN ('return', 'reject') THEN u.reason END,
      format('/approvals?month=%s&case=%s', to_char(u.month_start, 'YYYY-MM'), u.case_id),
      jsonb_build_object('month', to_char(u.month_start, 'YYYY-MM'), 'units', coalesce((
        SELECT jsonb_agg(d.name ORDER BY d.sort_order, d.department_id) FROM hr.roster_review_case_units(u.case_id) AS cu
        JOIN hr.department AS d ON d.department_id = cu.unit_id), '[]'::jsonb))
    FROM units AS u WHERE u.actor_id <> u.submitted_by
  ), members AS (
    -- A person's own roster, as last sent for the month: returned, or in the unit's roster that was sent or took effect.
    -- The manager who sent the unit's hears of it above.
    SELECT m.submission_id, m.employee_id, m.department_id, m.month_start, m.submitted_at, x.*
    FROM hr.roster_member_submission AS m
    CROSS JOIN LATERAL (
      (SELECT 'r' || e.event_id AS event_id, 'returned' AS state, e.actor_id, e.created_at, e.reason
        FROM hr.roster_member_submission_event AS e
        WHERE m.status = 'returned' AND e.submission_id = m.submission_id AND e.action = 'return'
        ORDER BY e.event_id DESC LIMIT 1)
      UNION ALL
      -- A roster sent again is news only to those whose days changed: from what was sent before it, or was in force.
      SELECT last.event_id, last.state, last.actor_id, last.created_at, NULL
      FROM (SELECT e.event_id::text, CASE e.action WHEN 'submit' THEN 'sent' ELSE 'effective' END AS state, e.actor_id, e.created_at,
          v.version_no
        FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a ON a.case_id = link.case_id
        JOIN hr.roster_version AS v ON v.version_id = a.version_id
        JOIN hr.roster_approval_event AS e ON e.case_id = a.case_id
        WHERE m.status = 'submitted' AND link.submission_id = m.submission_id AND e.action IN ('submit', 'effective')
          AND v.status IN ('submitted', 'effective', 'superseded') AND a.submitted_by <> m.employee_id
        ORDER BY e.event_id DESC LIMIT 1) AS last
      WHERE hr.roster_member_snapshot((
        SELECT q.version_id FROM hr.roster_version AS q WHERE q.department_id = m.department_id AND q.month_start = m.month_start
          AND q.version_no < last.version_no AND q.status <> 'draft' AND (last.state = 'sent' OR q.effective_at IS NOT NULL)
        ORDER BY q.version_no DESC LIMIT 1), m.employee_id) IS DISTINCT FROM m.snapshot
    ) AS x
    WHERE (p_employee IS NULL OR m.employee_id = p_employee) AND m.status IN ('submitted', 'returned')
      AND NOT EXISTS (SELECT 1 FROM hr.roster_member_submission AS n WHERE n.department_id = m.department_id
        AND n.month_start = m.month_start AND n.employee_id = m.employee_id AND n.submission_id > m.submission_id)
  ), member_updates AS (
    SELECT format('progress:submission:%s:%s', m.submission_id, m.event_id), m.employee_id, 'roster', 'roster_member',
      NULL::bigint, m.department_id, m.submitted_at, m.created_at, m.state, NULL::bigint, NULL::text, m.reason,
      format('/roster?month=%s&unit=%s&person=%s', to_char(m.month_start, 'YYYY-MM'), m.department_id, m.employee_id),
      jsonb_build_object('month', to_char(m.month_start, 'YYYY-MM'), 'unitId', m.department_id)
    FROM members AS m WHERE m.actor_id <> m.employee_id AND m.created_at > (SELECT s.at FROM since AS s)
  ), updates AS (
    SELECT * FROM case_updates UNION ALL SELECT * FROM unit_updates UNION ALL SELECT * FROM member_updates
  )
  SELECT u.event_key, u.recipient_id, u.page, u.case_id, u.created_at, p.name::text, d.name::text, u.submitted_at,
    jsonb_build_object('kind', 'update', 'key', u.event_key, 'of', u.kind, 'page', u.page, 'caseId', u.case_id::text,
      'path', u.path, 'state', u.state, 'at', u.created_at, 'step', u.step, 'next', u.next, 'reason', u.reason,
      'details', u.details)
  FROM updates AS u
  JOIN hr.employee AS p ON p.employee_id = u.recipient_id
  JOIN hr.department AS d ON d.department_id = u.department_id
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
              WHEN 'leave' THEN true
              WHEN 'leave_cancel' THEN EXISTS (
                SELECT 1 FROM hr.approval_case AS o WHERE o.case_id = x.leave_case_id AND o.status = 'approved')
                AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS y JOIN hr.approval_case AS b ON b.case_id = y.case_id
                  WHERE y.leave_case_id = x.leave_case_id AND y.case_id > x.case_id AND b.status IN ('submitted', 'approved'))
              -- A 調班 whose day is past cannot be sent again, only dropped.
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

CREATE OR REPLACE FUNCTION hr.punch_correction_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
      RETURN hr.approval_case_review(p_actor, v_case,
        CASE WHEN p_request->'returned' = 'true'::jsonb THEN 'drop' ELSE 'withdraw' END, NULL, NULL, NULL, p_switch);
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
        'firstMonth', to_char(first_month, 'YYYY-MM'),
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
          FROM generate_series((today - 7)::timestamp,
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
      RETURN hr.approval_case_review(p_actor, v_case,
        CASE WHEN p_request->'returned' = 'true'::jsonb THEN 'drop' ELSE 'withdraw' END, NULL, NULL, NULL, p_switch);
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

CREATE OR REPLACE FUNCTION hr.profile_change_request(p_actor integer, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  malformed constant jsonb := jsonb_build_object('status', 400, 'error', '申請資料的格式有誤，請重新載入後再試。');
  labels constant jsonb := '{"contact": "聯絡方式", "education": "學歷", "licenses": "證照"}';
  operation text := p_request ->> 'action';
  v_section text := p_request ->> 'section';
  v_note text;
  v_previous bigint;
  v_case bigint;
  checked jsonb;
  current_value jsonb;
  route record;
  outcome jsonb;
BEGIN
  IF operation = 'profileSubmit' THEN
    IF v_section IS NULL OR NOT labels ? v_section OR NOT p_request ? 'value'
      OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_request) AS k(key)
        WHERE k.key NOT IN ('action', 'section', 'value', 'note', 'previousCaseId'))
      OR jsonb_typeof(p_request -> 'note') NOT IN ('string', 'null')
      OR jsonb_typeof(p_request -> 'previousCaseId') NOT IN ('string', 'null') THEN
      RETURN malformed;
    END IF;
    v_note := nullif(btrim(p_request ->> 'note', E' \t\r\n　'), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '申請說明最多 200 字。'); END IF;
    IF p_request ->> 'previousCaseId' IS NOT NULL THEN
      IF p_request ->> 'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request ->> 'previousCaseId')::bigint;
    END IF;

    -- One employee's requests are sent one at a time, so a section never has two waiting at once.
    PERFORM pg_advisory_xact_lock(7102, p_actor);
    IF EXISTS (
      SELECT 1 FROM hr.profile_change AS c JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE c.employee_id = p_actor AND c.section = v_section AND a.status = 'submitted') THEN
      RETURN hr.roster_approval_error(409, format('%s已有審核中的申請，請先取回再修改。', labels ->> v_section));
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a JOIN hr.profile_change AS c ON c.case_id = a.case_id
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.status = 'returned' AND c.section = v_section
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    checked := hr.profile_change_clean(p_actor, v_section, p_request -> 'value');
    IF checked ? 'error' THEN RETURN checked; END IF;
    current_value := hr.profile_change_section(p_actor, v_section);
    IF hr.profile_change_canonical(v_section, checked -> 'value') = hr.profile_change_canonical(v_section, current_value)
    THEN
      RETURN hr.roster_approval_error(422, '資料沒有變更。');
    END IF;
    SELECT * INTO route FROM hr.profile_change_route(p_actor);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '尚未設定所屬單位，無法送出申請。'); END IF;

    BEGIN
      INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, block_reason, previous_case_id)
      VALUES ('profile_change', p_actor, route.route_unit, route.route_role, route.step_reason, v_previous)
      RETURNING case_id INTO v_case;
      INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action)
      VALUES (v_case, 1, route.step_person, ARRAY[route.step_unit],
        CASE WHEN route.step_unit = 1 THEN route.step_role END, 'approve');
      INSERT INTO hr.approval_case_event(case_id, actor_id, action) VALUES (v_case, p_actor, 'submit');
      INSERT INTO hr.profile_change(case_id, employee_id, section, before_value, after_value, note)
      VALUES (v_case, p_actor, v_section, current_value, checked -> 'value', v_note);
      IF route.step_person IS DISTINCT FROM p_actor THEN
        RETURN jsonb_build_object('caseId', v_case::text, 'effective', false);
      END IF;
      outcome := hr.approval_case_review(p_actor, v_case, 'approve', 1, NULL, NULL, NULL);
      IF outcome ? 'error' THEN RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = outcome ->> 'error'; END IF;
      outcome := hr.profile_change_apply(v_case);
      IF outcome IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = outcome ->> 'error'; END IF;
      RETURN jsonb_build_object('caseId', v_case::text, 'effective', true);
    EXCEPTION WHEN SQLSTATE 'P7102' THEN
      RETURN hr.roster_approval_error(409, SQLERRM);
    END;
  END IF;

  IF operation = 'profileWithdraw' THEN
    IF coalesce(p_request ->> 'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(404, '找不到這件個人資料申請。');
    END IF;
    v_case := (p_request ->> 'caseId')::bigint;
    IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type = 'profile_change') THEN
      RETURN hr.roster_approval_error(404, '找不到這件個人資料申請。');
    END IF;
    RETURN hr.approval_case_review(p_actor, v_case,
      CASE WHEN p_request->'returned' = 'true'::jsonb THEN 'drop' ELSE 'withdraw' END, NULL, NULL, NULL, NULL);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查個人資料申請操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN malformed;
END;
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
      -- 長假 counts the month's effective shifts inside it, since one can run over many months.
      'monthMinutes', (
        SELECT coalesce(sum(l.minutes), 0) FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_actor AND a.status = 'approved' AND NOT l.by_day AND l.starts_at >= v_starts
          AND l.starts_at < v_ends) + (
        SELECT coalesce(round(sum(extract(epoch FROM upper(s.span) - lower(s.span))) / 60), 0)::integer
        FROM hr.employee_month_shifts(p_actor, v_month) AS s
        WHERE EXISTS (SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND a.status = 'approved' AND l.by_day
            AND NOT isempty(hr.leave_taken(l, s.work_date)))),
      -- Leave starting in the month, 長假 from the month it was sent to the one it ends in (a withdrawn, rejected or dropped one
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
            WHEN NOT l.by_day THEN l.starts_at >= v_starts AND l.starts_at < v_ends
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
          WHERE w.employee_id = p_actor AND (w.work_date >= v_month AND w.work_date < v_month + interval '1 month'
            OR w.target_date >= v_month AND w.target_date < v_month + interval '1 month')
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, coalesce(x.ends_at, l.starts_at),
            hr.leave_cancel_card(a.case_id)
              - ARRAY['applicant', 'employeeNo', 'unit', 'closedAt', 'status', 'blockReason', 'submittedAt']
              || jsonb_build_object('leaveCaseId', x.leave_case_id::text)
          FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
          JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
          WHERE x.employee_id = p_actor AND (a.submitted_at >= v_starts AND a.submitted_at < v_ends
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

CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('canResubmit', (v.body->>'canResubmit')::boolean
      AND (v.body->>'closedAt')::timestamptz >= statement_timestamp() - interval '30 days',
    'canCancel', l.employee_id = p_actor AND v.body->>'status' = 'approved'
      AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
        WHERE x.leave_case_id = l.case_id AND a.status = 'submitted')
      AND CASE WHEN l.by_day THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - 1
        ELSE (SELECT max((s->>'date')::date) FROM jsonb_array_elements(l.shifts) AS s) END
        >= (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date - 7,
    'cancellations', coalesce((
      SELECT jsonb_agg(jsonb_build_object('caseId', x.case_id::text, 'status', a.status, 'endsAt', x.ends_at,
        'beforeEndsAt', x.before_ends_at, 'submittedAt', a.submitted_at) ORDER BY x.case_id DESC)
      FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
      WHERE x.leave_case_id = l.case_id AND hr.approval_case_view(p_actor, x.case_id) IS NOT NULL), '[]'::jsonb),
    'leave', jsonb_build_object(
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
    'originalEndsAt', (
      SELECT x.before_ends_at FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
      WHERE x.leave_case_id = l.case_id AND x.ends_at IS NOT NULL AND a.status = 'approved'
      ORDER BY x.case_id LIMIT 1),
    'minutes', l.minutes, 'byDay', l.by_day, 'days', CASE WHEN l.by_day
      THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - (l.starts_at AT TIME ZONE 'Asia/Taipei')::date END,
    'shifts', l.shifts, 'reason', CASE WHEN NOT h.hidden THEN l.reason END,
    'lateReason', CASE WHEN NOT h.hidden THEN l.late_reason END,
    'annual', CASE WHEN NOT h.hidden THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'comp', CASE WHEN NOT h.hidden THEN c.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (c.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'substitutes', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', s.work_date, 'employeeId', s.employee_id, 'name', c.name,
          'unit', cd.name, 'status', coalesce(st.status, 'waiting'),
          'change', jsonb_build_object('employeeId', s.employee_id, 'employee', c.name, 'date', s.work_date,
            'before', hr.roster_day_label(s.before_day), 'after', hr.roster_day_label(s.after_day)))
        ORDER BY s.work_date)
      FROM hr.leave_substitute AS s
      JOIN hr.employee AS c ON c.employee_id = s.employee_id
      LEFT JOIN hr.department AS cd ON cd.department_id = c.department_id
      LEFT JOIN hr.approval_case_step AS st
        ON st.case_id = s.case_id AND st.action = 'confirm' AND st.employee_id = s.employee_id
      WHERE s.case_id = l.case_id), '[]'::jsonb)),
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
      -- By the confirming step, which stays when an early end takes their shift off the leave.
      EXISTS (SELECT 1 FROM hr.approval_case_step AS s
        WHERE s.case_id = l.case_id AND s.employee_id = p_actor AND s.action = 'confirm')
        AND l.employee_id <> p_actor AND NOT r.managing AS hidden
  ) AS h
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  LEFT JOIN LATERAL (
    SELECT hr.comp_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'compensatory'
  ) AS c ON true
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$function$;

DROP FUNCTION hr.leave_cancel_plan(bigint, timestamptz, bigint);
CREATE OR REPLACE FUNCTION hr.leave_cancel_plan(p_leave bigint, p_ends timestamp with time zone, p_case bigint, p_since date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  -- Seven days back, or further to p_since, where the returned 銷假 being sent again began.
  earliest date := least((statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date - 7, p_since);
  l hr.leave_request%ROWTYPE;
  x hr.leave_cancellation%ROWTYPE;
  v_status text;
  v_before timestamptz;
  v_shifts jsonb;
  v_covers jsonb;
  v_from date;
  v_last date;
  v_quote jsonb;
  v_back jsonb;
  v_cover record;
  v_problem text;
BEGIN
  SELECT * INTO STRICT l FROM hr.leave_request WHERE case_id = p_leave;
  SELECT a.status INTO v_status FROM hr.approval_case AS a WHERE a.case_id = p_leave;
  IF p_case IS NOT NULL THEN
    SELECT * INTO STRICT x FROM hr.leave_cancellation WHERE case_id = p_case;
  END IF;
  v_before := coalesce(x.before_ends_at, l.ends_at);
  v_shifts := coalesce(x.before_shifts, l.shifts);
  v_from := CASE WHEN l.by_day THEN (coalesce(p_ends, l.starts_at) AT TIME ZONE 'Asia/Taipei')::date ELSE (
    SELECT min((s->>'date')::date) FROM jsonb_array_elements(v_shifts) AS s
    WHERE p_ends IS NULL OR (s->>'start')::timestamptz >= p_ends) END;
  v_covers := coalesce(x.covers, (
    SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'date', s.work_date, 'before', s.after_day,
      'after', s.before_day) ORDER BY s.work_date)
    FROM hr.leave_substitute AS s WHERE s.case_id = p_leave AND s.work_date >= v_from), '[]'::jsonb);
  IF l.by_day THEN
    -- The shifts of 長假 are those rostered now, not only those there were when it was sent.
    v_last := (v_before AT TIME ZONE 'Asia/Taipei')::date - 1;
    v_quote := hr.leave_day_quote(l.employee_id, v_from, v_last);
    v_back := v_quote->'shifts';
  ELSE
    SELECT coalesce(jsonb_agg(s ORDER BY s->>'date'), '[]'::jsonb) INTO v_back
    FROM jsonb_array_elements(v_shifts) AS s WHERE (s->>'date')::date >= v_from;
  END IF;

  IF v_status <> 'approved' OR l.ends_at <> v_before THEN
    v_problem := '原請假已變更，請重新申請銷假。';
  ELSIF p_case IS NULL AND v_from < earliest THEN
    v_problem := format('只能取消 %s 月 %s 日以後的請假。', to_char(earliest, 'FMMM'), to_char(earliest, 'FMDD'));
  END IF;
  IF v_problem IS NULL THEN
    FOR v_cover IN
      SELECT (c->>'employeeId')::integer AS person, (c->>'date')::date AS day, c->'before' AS taken, e.name
      FROM jsonb_array_elements(v_covers) AS c JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer
      ORDER BY c->>'date'
    LOOP
      v_problem := CASE
        WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_cover.taken->'segments') AS g
          WHERE (g->>'start')::timestamptz <= statement_timestamp()) THEN '已開始代班，不能銷假。'
        WHEN hr.roster_day_content(hr.roster_effective_day(v_cover.person, v_cover.day))
          IS DISTINCT FROM hr.roster_day_content(v_cover.taken) THEN '這天的班表已變更，不能銷假。'
        WHEN EXISTS (
          SELECT 1 FROM hr.leave_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
          CROSS JOIN jsonb_array_elements(v_cover.taken->'segments') AS g
          WHERE o.employee_id = v_cover.person AND a.status IN ('submitted', 'approved')
            AND hr.leave_taken(o, v_cover.day) && tstzrange((g->>'start')::timestamptz, (g->>'end')::timestamptz)
        ) THEN '這天已申請請假，不能銷假。'
        WHEN EXISTS (
          SELECT 1 FROM hr.punch_correction AS p JOIN hr.approval_case AS a ON a.case_id = p.case_id
          WHERE p.employee_id = v_cover.person AND p.work_date = v_cover.day AND a.status IN ('submitted', 'approved')
        ) THEN '這天已申請補打卡，不能銷假。'
        WHEN hr.roster_case_busy(ARRAY[v_cover.person], ARRAY[v_cover.day], p_case)
          THEN '這天有處理中的調班或代班，不能銷假。' END;
      IF v_problem IS NOT NULL THEN
        v_problem := format('%s 月 %s 日：代班人 %s %s', to_char(v_cover.day, 'FMMM'), to_char(v_cover.day, 'FMDD'),
          v_cover.name, v_problem);
        EXIT;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('from', v_from, 'shifts', v_back,
    'minutes', (SELECT coalesce(sum((s->>'minutes')::integer), 0) FROM jsonb_array_elements(v_back) AS s),
    'days', CASE WHEN l.by_day THEN v_last - v_from + 1 END,
    -- Days without an effective roster are rostered as usual once the leave is given back; a blank day on a roster
    -- already in force stays without a shift.
    'unrosteredDays', coalesce((v_quote->>'unrosteredDays')::integer, 0),
    'emptyDays', CASE WHEN l.by_day THEN (
      SELECT count(*) FROM generate_series(v_from::timestamp, v_last::timestamp, interval '1 day') AS g(day)
      WHERE hr.roster_effective_day(l.employee_id, g.day::date)->>'unscheduled' = 'true') ELSE 0 END,
    'covers', v_covers, 'problem', v_problem);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.leave_cancel_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  l hr.leave_request%ROWTYPE;
  v_leave bigint;
  v_kept date;
  v_ends timestamptz;
  v_plan jsonb;
  v_note text;
  v_previous bigint;
  v_since date;
  v_person integer;
  v_case bigint;
BEGIN
  IF coalesce(p_request->>'cancelCaseId', '') !~ '^\d{1,18}$' THEN
    RETURN hr.roster_approval_error(400, '請檢查請假申請。');
  END IF;
  v_leave := (p_request->>'cancelCaseId')::bigint;
  IF p_request->>'previousCaseId' IS NOT NULL THEN
    IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    v_previous := (p_request->>'previousCaseId')::bigint;
  END IF;
  IF p_request->>'action' = 'leaveSubmit' THEN
    v_note := nullif(btrim(p_request->>'reason', blank), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '銷假說明最多 200 字。'); END IF;
    -- The applicant and every 代班人 are locked as for leave, 調班 and 補打卡, everyone in id order; the leave is read
    -- after that, so an approval cannot change it in between.
    FOR v_person IN
      SELECT p_actor UNION SELECT s.employee_id FROM hr.leave_substitute AS s JOIN hr.leave_request AS o USING (case_id)
      WHERE s.case_id = v_leave AND o.employee_id = p_actor ORDER BY 1
    LOOP
      PERFORM pg_advisory_xact_lock(7101, v_person);
    END LOOP;
  END IF;
  SELECT * INTO l FROM hr.leave_request WHERE case_id = v_leave AND employee_id = p_actor;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404, '找不到這件請假申請。'); END IF;
  IF NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE case_id = v_leave AND status = 'approved') THEN
    RETURN hr.roster_approval_error(409, '只有已核准的請假可以銷假。');
  END IF;
  IF EXISTS (SELECT 1 FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
    WHERE x.leave_case_id = v_leave AND a.status = 'submitted') THEN
    RETURN hr.roster_approval_error(409, '這件請假已有處理中的銷假。');
  END IF;

  IF p_request->>'lastDate' IS NOT NULL THEN
    IF p_request->>'lastDate' !~ '^\d{4}-\d{2}-\d{2}$' THEN
      RETURN hr.roster_approval_error(422, '請檢查最後請假日。');
    END IF;
    v_kept := (p_request->>'lastDate')::date;
    IF l.by_day THEN
      IF v_kept < (l.starts_at AT TIME ZONE 'Asia/Taipei')::date
        OR v_kept >= (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - 1 THEN
        RETURN hr.roster_approval_error(422, '最後請假日要在原請假期間內，並早於原結束日。');
      END IF;
      v_ends := (v_kept + 1)::timestamp AT TIME ZONE 'Asia/Taipei';
    ELSE
      SELECT (s->>'end')::timestamptz INTO v_ends FROM jsonb_array_elements(l.shifts) AS s
      WHERE (s->>'date')::date = v_kept
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS n WHERE (n->>'date')::date > v_kept);
      IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '請選擇最後請假的班次。'); END IF;
    END IF;
  END IF;

  -- One sent again within 30 days of its return can go back as far as it did.
  IF v_previous IS NOT NULL THEN
    SELECT (hr.leave_cancel_plan(v_leave, x.ends_at, x.case_id)->>'from')::date INTO v_since
    FROM hr.approval_case AS a JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
    WHERE a.case_id = v_previous AND a.employee_id = p_actor AND x.leave_case_id = v_leave AND a.status = 'returned'
      AND a.closed_at >= statement_timestamp() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。'); END IF;
  END IF;
  v_plan := hr.leave_cancel_plan(v_leave, v_ends, NULL, v_since);
  IF p_request->>'action' = 'leaveQuote' THEN
    -- people: the 代班人 who have to agree, in the order they are asked.
    RETURN (v_plan - 'covers') || jsonb_build_object('changes', hr.roster_change_labels(v_plan->'covers'),
      'people', coalesce((
        SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
          ORDER BY f.first_day, e.employee_id)
        FROM (SELECT (c->>'employeeId')::integer AS person, min(c->>'date') AS first_day
          FROM jsonb_array_elements(v_plan->'covers') AS c GROUP BY 1) AS f
        JOIN hr.employee AS e ON e.employee_id = f.person AND e.employment_status = 'active'
        JOIN hr.department AS d ON d.department_id = e.department_id), '[]'::jsonb));
  END IF;
  IF v_plan->>'problem' IS NOT NULL THEN RETURN hr.roster_approval_error(422, v_plan->>'problem'); END IF;

  -- A 代班人 who has left cannot agree and does not need to: their day is put back all the same.
  BEGIN
    v_case := hr.approval_case_open(p_actor, 'leave_cancel', v_previous, p_switch, ARRAY(
      SELECT e.employee_id FROM jsonb_array_elements(v_plan->'covers') AS c
      JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer AND e.employment_status = 'active'
      ORDER BY c->>'date'));
  EXCEPTION WHEN SQLSTATE 'P7101' THEN
    RETURN hr.roster_approval_error(422, SQLERRM);
  END;
  INSERT INTO hr.leave_cancellation(case_id, leave_case_id, employee_id, ends_at, minutes, before_ends_at,
    before_minutes, before_shifts, covers, reason)
  VALUES (v_case, v_leave, p_actor, v_ends, (v_plan->>'minutes')::integer, l.ends_at, l.minutes, l.shifts,
    v_plan->'covers', v_note);
  RETURN jsonb_build_object('caseId', v_case::text);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.leave_cancel_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('canResubmit', (v.body->>'canResubmit')::boolean
      AND (v.body->>'closedAt')::timestamptz >= statement_timestamp() - interval '30 days',
    'cancel', jsonb_build_object('leaveCaseId', x.leave_case_id::text,
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'byDay', l.by_day, 'startsAt', l.starts_at,
    'endsAt', x.ends_at, 'beforeEndsAt', x.before_ends_at, 'days', p.plan->'days', 'minutes', p.plan->'minutes',
    'shifts', CASE WHEN h.hidden THEN '[]'::jsonb ELSE p.plan->'shifts' END,
    -- The leave as it was sent, for the shifts to choose from when a returned 銷假 is sent again.
    'beforeShifts', CASE WHEN h.hidden THEN '[]'::jsonb ELSE x.before_shifts END,
    'changes', hr.roster_change_labels((
      SELECT jsonb_agg(c ORDER BY c->>'date') FROM jsonb_array_elements(x.covers) AS c
      WHERE NOT h.hidden OR (c->>'employeeId')::integer = p_actor)),
    'emptyDays', p.plan->'emptyDays', 'unrosteredDays', p.plan->'unrosteredDays',
    'problem', CASE WHEN v.body->>'status' = 'submitted' AND NOT h.hidden THEN p.plan->>'problem' END,
    'reason', CASE WHEN NOT h.hidden THEN x.reason END,
    'annual', CASE WHEN NOT h.hidden AND l.leave_type = 'annual' THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer + x.minutes END) END,
    'comp', CASE WHEN NOT h.hidden THEN k.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (k.balance->>'balanceMinutes')::integer + x.minutes END) END),
    'hours', CASE WHEN r.managing THEN hr.case_month_hours(x.case_id) END)
  FROM hr.leave_cancellation AS x
  JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, x.case_id) AS body) AS v
  CROSS JOIN LATERAL (SELECT hr.leave_cancel_plan(x.leave_case_id, x.ends_at, x.case_id) AS plan) AS p
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = x.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) AS managing
  ) AS r
  CROSS JOIN LATERAL (SELECT x.employee_id <> p_actor AND NOT r.managing AS hidden) AS h
  CROSS JOIN LATERAL (SELECT hr.annual_leave_balance(l.employee_id) AS balance) AS b
  LEFT JOIN LATERAL (
    SELECT hr.comp_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'compensatory'
  ) AS k ON true
  WHERE x.case_id = p_case AND v.body IS NOT NULL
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
    -- The same date when both work it; otherwise the colleague's work days, up to the end of the next month, that
    -- are the applicant's days off, while the colleague is off on the applicant's date.
    RETURN jsonb_build_object('mine', hr.roster_day_label(v_mine), 'dates', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(t.day)) ORDER BY g.day)
      FROM generate_series(today::timestamp, date_trunc('month', v_date) + interval '2 months' - interval '1 day',
        interval '1 day') AS g(day)
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(v_target, g.day::date) AS day) AS t
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
      WHERE v_mine->>'kind' = 'work' AND t.day->>'kind' = 'work'
        AND ((t.day->'segments'->0->>'start')::timestamptz <= statement_timestamp()) IS NOT TRUE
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

CREATE OR REPLACE FUNCTION hr.shift_swap_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object(
    -- One whose day is past cannot be sent again, only dropped.
    'canResubmit', (v.body->>'canResubmit')::boolean
      AND w.work_date >= (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date,
    'swap', jsonb_build_object('date', w.work_date, 'targetDate', w.target_date,
    'target', CASE WHEN t.employee_id IS NOT NULL
      THEN jsonb_build_object('employeeId', t.employee_id, 'name', t.name, 'unit', d.name) END, 'reason', w.reason,
    'changes', CASE WHEN t.employee_id IS NOT NULL
        THEN hr.roster_change_labels(hr.roster_swap_changes(w.days))
      -- Read by the applicant and their managers only, so days off keep their names.
      ELSE (
        SELECT coalesce(jsonb_agg(l.item || jsonb_build_object(
            'before', (l.item->'before') || jsonb_build_object('name', c.item->'before'->'name'),
            'after', (l.item->'after') || jsonb_build_object('name', c.item->'after'->'name')) ORDER BY l.ordinality), '[]'::jsonb)
        FROM jsonb_array_elements(hr.roster_change_labels(hr.roster_swap_changes(w.days))) WITH ORDINALITY AS l(item, ordinality)
        JOIN jsonb_array_elements(hr.roster_swap_changes(w.days)) WITH ORDINALITY AS c(item, ordinality) USING (ordinality)) END),
    'hours', CASE WHEN r.managing THEN hr.case_month_hours(w.case_id) END,
    -- Nobody takes over a shift moved to the applicant's own day off, so its managers see how many of the unit work on
    -- both days before and after, counted as the unit's calendar does: 長假 off, other leave still on.
    'staffing', CASE WHEN r.managing AND w.target_employee_id IS NULL THEN (
      SELECT jsonb_agg(jsonb_build_object('date', c->'date', 'before', o.working + (c->'before'->>'kind' = 'work')::integer,
        'after', o.working + (c->'after'->>'kind' = 'work')::integer) ORDER BY c->>'date')
      FROM jsonb_array_elements(hr.roster_swap_changes(w.days)) AS c
      CROSS JOIN LATERAL (
        SELECT count(*) AS working FROM hr.approval_case AS a JOIN hr.employee AS e ON e.department_id = a.department_id
        WHERE a.case_id = w.case_id AND e.employment_status = 'active' AND e.employee_id <> w.employee_id
          AND hr.roster_effective_day(e.employee_id, (c->>'date')::date)->>'kind' = 'work'
          AND hr.long_leaves(ARRAY[e.employee_id], (c->>'date')::date, (c->>'date')::date, false) = '[]'::jsonb
      ) AS o) END)
  FROM hr.shift_swap AS w
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, w.case_id) AS body) AS v
  CROSS JOIN LATERAL (SELECT EXISTS (
    SELECT 1 FROM hr.approval_case_step AS s
    WHERE s.case_id = w.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
  ) AS managing) AS r
  LEFT JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
  LEFT JOIN hr.department AS d ON d.department_id = t.department_id
  WHERE w.case_id = p_case AND v.body IS NOT NULL
$function$;

CREATE OR REPLACE FUNCTION hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer, p_starts timestamp with time zone DEFAULT NULL::timestamp with time zone, p_ends timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_date date := (p_shift->>'date')::date;
  mine jsonb;
  theirs jsonb;
  v_after jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF v_date < today THEN
    problem := '代班的班次不能早於今天。';
  ELSIF p_substitute = p_employee THEN
    problem := '不能指定自己為代班人。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_substitute AND employment_status = 'active') THEN
    problem := '找不到可代班的在職同仁。';
  ELSIF NOT EXISTS (
    SELECT 1 FROM hr.employee AS c JOIN hr.employee AS e ON e.department_id = c.department_id
    WHERE c.employee_id = p_substitute AND e.employee_id = p_employee
  ) THEN
    problem := '代班人要和你同單位。';
  ELSIF EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_substitute AND l.by_day AND a.status IN ('submitted', 'approved')
      AND NOT isempty(hr.leave_taken(l, v_date))
  ) THEN
    problem := '代班人這天已有長假申請，不能代班。';
  ELSE
    theirs := hr.roster_effective_day(p_substitute, v_date);
    problem := CASE WHEN theirs IS NULL THEN '代班人這天沒有已生效的班表。'
      WHEN theirs->>'kind' = 'work' THEN '代班人這天已有班，不能代班。' END;
  END IF;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('changes', '[]'::jsonb, 'problem', problem);
  END IF;
  mine := hr.roster_effective_day(p_employee, v_date);
  v_after := mine;
  IF p_shift->>'whole' = 'false' AND p_starts IS NOT NULL AND p_ends IS NOT NULL THEN
    v_after := (mine - 'duty') || jsonb_build_object('shiftTypeVersionId', NULL, 'segments', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'start', to_char(greatest(g.starts_at, p_starts) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
          'end', to_char(least(g.ends_at, p_ends) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'))
        ORDER BY g.starts_at)
      FROM (
        SELECT (x->>'start')::timestamptz AS starts_at, (x->>'end')::timestamptz AS ends_at
        FROM jsonb_array_elements(mine->'segments') AS x
      ) AS g
      WHERE g.starts_at < p_ends AND g.ends_at > p_starts), '[]'::jsonb));
  END IF;
  IF theirs ? 'duty' THEN
    IF v_after ? 'duty' THEN
      RETURN jsonb_build_object('changes', '[]'::jsonb, 'problem', '代班人這天已有值班，不能再接這班的值班。');
    END IF;
    v_after := v_after || jsonb_build_object('duty', theirs->'duty');
  END IF;
  v_changes := jsonb_build_array(jsonb_build_object('employeeId', p_substitute, 'date', v_date, 'before', theirs,
    'after', v_after));
  problem := CASE hr.roster_shift_conflict(p_substitute, v_changes)
    WHEN 'leave' THEN '代班人這段時間已有請假申請，不能代班。'
    WHEN 'overtime' THEN '代班人這段時間已有加班申請，不能代班。' END;
  IF problem IS NULL AND hr.roster_case_overlap(v_changes) THEN
    problem := '代班後會和代班人前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('changes', v_changes, 'problem', problem);
END;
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
    WHEN hr.roster_case_incoming(p_employee, p_starts, p_ends) THEN '加班時間與處理中的調班或代班重疊。'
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

CREATE OR REPLACE FUNCTION hr.roster_case_apply(p_case bigint, p_actor integer, p_changes jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  person integer;
  part record;
  replaced bigint;
  written bigint;
  gone text;
  item jsonb;
  target bigint;
BEGIN
  FOR person IN
    SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(p_changes) AS c ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7101, person);
  END LOOP;
  PERFORM pg_advisory_xact_lock(8292, 1);

  -- Whoever takes a shift must still be working here; giving a day back needs nobody.
  SELECT string_agg(DISTINCT e.name, '、') INTO gone
  FROM jsonb_array_elements(p_changes) AS c JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer
  WHERE c->'after'->>'kind' = 'work' AND e.employment_status <> 'active';
  IF gone IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = gone || ' 已離職或留職停薪，請退回申請人。';
  END IF;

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
          shift_type_version_id, duty_version_id)
        VALUES (written, (item->>'employeeId')::integer, (item->>'date')::date, item->'after'->>'kind',
          item->'after'->>'code', (item->'after'->>'shiftTypeId')::bigint,
          (item->'after'->>'shiftTypeVersionId')::bigint, (item->'after'->'duty'->>'versionId')::bigint)
        RETURNING roster_day_id INTO target;
      ELSE
        UPDATE hr.roster_day SET day_kind = item->'after'->>'kind', shift_code = item->'after'->>'code',
          shift_type_id = (item->'after'->>'shiftTypeId')::bigint,
          shift_type_version_id = (item->'after'->>'shiftTypeVersionId')::bigint,
          duty_version_id = (item->'after'->'duty'->>'versionId')::bigint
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
$function$;

CREATE OR REPLACE FUNCTION hr.roster_unit_sheet_check(p_version bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH version AS (
    SELECT v.* FROM hr.roster_version AS v WHERE v.version_id = p_version
  ), overlap AS (
    SELECT DISTINCT d.employee_id, d.work_date, other.work_date AS other_date
    FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
    JOIN hr.roster_day AS other ON other.employee_id = d.employee_id AND other.work_date BETWEEN d.work_date - 1 AND d.work_date + 1
    JOIN hr.roster_version AS ov ON ov.version_id = other.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(other) AS os
    WHERE ov.status IN ('draft', 'submitted', 'effective')
      AND (other.version_id <> d.version_id OR (s.roster_day_id, s.segment_no) <> (os.roster_day_id, os.segment_no))
      AND NOT (ov.version_id <> v.version_id AND ov.status = 'effective' AND ov.department_id = v.department_id
        AND ov.month_start = v.month_start)
      AND hr.roster_paid_ranges(d.shift_code, d.work_date, s.starts_at, s.ends_at)
        && hr.roster_paid_ranges(other.shift_code, other.work_date, os.starts_at, os.ends_at)
  ), away AS (
    SELECT d.employee_id, d.work_date FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE d.day_kind = 'work' AND EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = d.employee_id AND l.by_day AND a.status = 'approved' AND NOT isempty(hr.leave_taken(l, d.work_date)))
  ), force AS (
    SELECT e.version_id, e.month_start FROM version AS v JOIN hr.roster_version AS e
      ON e.department_id = v.department_id AND e.month_start = v.month_start AND e.status = 'effective' AND e.version_id <> v.version_id
  ), asked AS (
    SELECT DISTINCT l.employee_id, (s->>'date')::date AS work_date
    FROM force AS f JOIN hr.leave_request AS l ON NOT l.by_day
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
    WHERE (s->>'date')::date >= f.month_start AND (s->>'date')::date < f.month_start + interval '1 month'
  ), leave AS (
    -- People the version leaves out keep the roster in force.
    SELECT k.employee_id, k.work_date FROM asked AS k CROSS JOIN force AS f
    WHERE EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = p_version AND d.employee_id = k.employee_id)
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = f.version_id AND d.employee_id = k.employee_id
        AND d.work_date = k.work_date)
      AND (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(p_version, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
        IS DISTINCT FROM
        (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(f.version_id, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
  ), inside AS (
    -- A leave over several days can run across a day off, and would take a shift put there without its hours.
    SELECT DISTINCT d.employee_id, d.work_date
    FROM version AS v CROSS JOIN force AS f JOIN hr.roster_day AS d ON d.version_id = v.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
    JOIN hr.leave_request AS l ON l.employee_id = d.employee_id AND NOT l.by_day
      AND l.starts_at < s.ends_at AND l.ends_at > s.starts_at
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    WHERE d.day_kind = 'work'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS x WHERE (x->>'date')::date = d.work_date)
      AND NOT EXISTS (SELECT 1 FROM hr.roster_day AS k WHERE k.version_id = f.version_id AND k.employee_id = d.employee_id
        AND k.work_date = d.work_date AND k.day_kind = 'work')
  ), problems AS (
    SELECT o.employee_id, o.work_date, 'overlap' AS kind, CASE WHEN o.other_date = o.work_date THEN '當天的時段互相重疊'
      ELSE '和 ' || to_char(o.other_date, 'FMMM/FMDD') || ' 的班次時段重疊' END AS message FROM overlap AS o
    UNION ALL SELECT w.employee_id, w.work_date, 'longLeave', '已核准長假，不能排班' FROM away AS w
    UNION ALL SELECT l.employee_id, l.work_date, 'leave', '已有請假申請，請先銷假再改班' FROM leave AS l
    UNION ALL SELECT i.employee_id, i.work_date, 'leave', '在請假期間內，請先銷假再排班' FROM inside AS i
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'date', to_char(p.work_date, 'YYYY-MM-DD'),
    'kind', p.kind, 'message', p.message) ORDER BY p.work_date, p.employee_id, p.kind), '[]'::jsonb)
  FROM problems AS p
$function$;

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY['hr.approval_case_stalled(bigint)', 'hr.roster_shift_conflict(integer, jsonb)',
    'hr.roster_case_incoming(integer, timestamptz, timestamptz)', 'hr.leave_cancel_plan(bigint, timestamptz, bigint, date)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
END;
$permissions$;
RESET ROLE;
