SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 逐班代班人: a leave can name a 代班人 for each shift it takes, a different colleague for each if need be, instead of
-- one colleague for a leave of one whole shift.
-- * hr.leave_substitute keeps one row a shift: the colleague and their day before and after, as they were when the
--   leave was sent. A shift the leave takes whole is covered whole; a shift it takes only part of is covered by the
--   same shift for just that part. The columns hr.leave_request had for one 代班人 move here and are dropped.
-- * Every colleague asked gets a confirming step of their own, first on the route in the order of the first shift
--   they cover; they answer at once rather than in turn, the managers wait for all of them, and one decline ends the
--   case. The applicant can withdraw until a manager approves, a colleague's agreement no longer stops it (調班 too).
-- * The 請假 quote lists for each shift from today on the colleagues of the applicant's unit who could cover it.
-- * Approval writes every colleague's days through hr.roster_case_changes as before, so the month hours, the roster
--   marks and the checks against a changed roster cover every 代班人.
-- Replaced: hr.approval_case_open (a list of confirmers), hr.substitute_plan (part of a shift), hr.approval_case_review,
-- hr.approval_case_view, hr.roster_case_busy, hr.roster_case_changes, hr.leave_request_card, hr.leave_request_detail,
-- hr.roster_workspace_draft, hr.shift_swap_request and hr.leave_request_request. The rows of hr.leave_request that
-- name a 代班人 are copied into hr.leave_substitute before the columns go.

-- 代班人: one row for each shift of a leave a colleague covers, with the colleague's day before and after as they were
-- when the leave was sent. A shift belongs to the date it starts on, so a leave has at most one row a date.
CREATE TABLE hr.leave_substitute (
  case_id bigint NOT NULL REFERENCES hr.leave_request(case_id),
  work_date date NOT NULL,
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  before_day jsonb NOT NULL CHECK (jsonb_typeof(before_day) = 'object'),
  after_day jsonb NOT NULL CHECK (jsonb_typeof(after_day) = 'object'),
  PRIMARY KEY (case_id, work_date)
);
CREATE INDEX ix_leave_substitute_employee ON hr.leave_substitute(employee_id, work_date);
ALTER TABLE hr.leave_substitute ENABLE ROW LEVEL SECURITY;

-- The leave sent with one 代班人 so far: substitute_days holds the applicant's day, then the colleague's.
INSERT INTO hr.leave_substitute(case_id, work_date, employee_id, before_day, after_day)
SELECT l.case_id, (l.substitute_days->1->>'date')::date, l.substitute_employee_id, l.substitute_days->1,
  l.substitute_days->0
FROM hr.leave_request AS l
WHERE l.substitute_employee_id IS NOT NULL;

-- A case can have several confirming steps, still always before the managers' (hr.approval_case_open orders them).
ALTER TABLE hr.approval_case_step DROP CONSTRAINT approval_case_step_confirm_check;
ALTER TABLE hr.approval_case_step ADD CONSTRAINT approval_case_step_confirm_check
  CHECK (CASE WHEN action = 'confirm'
    THEN employee_id IS NOT NULL AND status IN ('waiting', 'confirmed', 'declined')
    ELSE status NOT IN ('confirmed', 'declined') END);

-- Opens a case on the applicant's current route: the steps below the hospital approve in order, and the hospital
-- step either approves (no step below it) or waits for the last step below it to decide. Each colleague in
-- p_confirmers (once, in the order given) gets a confirming step first, and the route follows them; a colleague's
-- unit is only shown, it adds no step.
DROP FUNCTION hr.approval_case_open(integer, text, bigint, bigint, integer);
CREATE FUNCTION hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint,
  p_confirmers integer[] DEFAULT '{}')
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  route record;
  new_case bigint;
  confirmers integer[];
BEGIN
  SELECT * INTO route FROM hr.approval_personal_route(p_employee, p_case_type);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = '尚未設定所屬單位，無法送出簽核。';
  END IF;
  confirmers := ARRAY(
    SELECT c.id FROM unnest(coalesce(p_confirmers, '{}')) WITH ORDINALITY AS c(id, ordinality)
    GROUP BY c.id ORDER BY min(c.ordinality));
  IF EXISTS (
    SELECT 1 FROM unnest(confirmers) AS c(id) LEFT JOIN hr.employee AS e ON e.employee_id = c.id
    WHERE e.department_id IS NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = '對象同仁尚未設定所屬單位。';
  END IF;
  INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, block_reason, previous_case_id,
    switch_id)
  VALUES (p_case_type, p_employee, route.department_id, route.initiator_role, route.reason, p_previous, p_switch)
  RETURNING case_id INTO new_case;
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action)
  SELECT new_case, c.ordinality, c.id, ARRAY[e.department_id], 'confirm'
  FROM unnest(confirmers) WITH ORDINALITY AS c(id, ordinality)
  JOIN hr.employee AS e ON e.employee_id = c.id;
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, action)
  SELECT new_case, s.ordinality + cardinality(confirmers), (s.step->>'employee_id')::integer,
    ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x), 'approve'
  FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step, ordinality);
  INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action)
  VALUES (new_case, jsonb_array_length(route.lower_steps) + 1 + cardinality(confirmers), route.hospital_person,
    ARRAY[1], route.hospital_role, route.hospital_action);
  INSERT INTO hr.approval_case_event(case_id, actor_id, action, switch_id) VALUES (new_case, p_employee, 'submit', p_switch);
  RETURN new_case;
END;
$$;

-- Whether p_substitute can cover p_employee's shift p_shift (one shift of hr.leave_quote) for the leave from p_starts
-- to p_ends, and the one change it would make: the colleague's day off becomes the applicant's shift, or, when the
-- leave takes only part of the shift, the same shift for just that part. The colleague is of the applicant's unit
-- and off that day on an effective roster, and the day must not overlap their days before and after it. The problem
-- is the first rule broken, or NULL.
DROP FUNCTION hr.substitute_plan(integer, jsonb, integer);
CREATE FUNCTION hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer,
  p_starts timestamptz DEFAULT NULL, p_ends timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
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
    v_after := mine || jsonb_build_object('shiftTypeVersionId', NULL, 'segments', coalesce((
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
  v_changes := jsonb_build_array(jsonb_build_object('employeeId', p_substitute, 'date', v_date, 'before', theirs,
    'after', v_after));
  IF hr.roster_case_overlap(v_changes) THEN
    problem := '代班後會和代班人前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('changes', v_changes, 'problem', problem);
END;
$$;

-- Withdraw, confirm, decline, approve, return or reject a shared case with the roster's rules: only the person on
-- the current step, while their assignment still holds; the last step below the hospital chooses whether the
-- hospital approves or is told, and approves for the hospital too when it is the same person. Each colleague on a
-- confirming step agrees or declines (with a reason) on their own step before any manager acts, and one decline ends
-- the case. The applicant withdraws until a manager approves; a colleague's agreement no longer stops it. The case
-- row is locked, so a step sent twice at once (LINE and a browser) takes effect once.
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
    IF EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve') THEN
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


-- A shared case as the viewer may see it: the applicant, each colleague on a confirming step, each approver once the
-- case reached their step (or after they acted) and a notified recipient. While a colleague has not agreed, every
-- waiting confirming step is current, the assignee names them all, and no manager sees the case.
CREATE OR REPLACE FUNCTION hr.approval_case_view(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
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
        ELSE '目前關卡的簽核人已失效，需由管理者處理。' END END),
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
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case_event WHERE case_id = p_case AND action = 'approve'),
    'canResubmit', a.employee_id = p_actor AND a.status = 'returned'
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
$$;


-- Whether one of p_employees on one of p_dates is already in a 調班 or a leave with a 代班人 still being approved,
-- other than p_except. A swap holds both people on both dates; a 代班人 holds the applicant and the colleague on the
-- date of the shift the colleague covers.
CREATE OR REPLACE FUNCTION hr.roster_case_busy(p_employees integer[], p_dates date[], p_except bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (w.employee_id = ANY(p_employees) OR w.target_employee_id = ANY(p_employees))
      AND (w.work_date = ANY(p_dates) OR w.target_date = ANY(p_dates))
  ) OR EXISTS (
    SELECT 1 FROM hr.leave_substitute AS s
    JOIN hr.leave_request AS l ON l.case_id = s.case_id
    JOIN hr.approval_case AS a ON a.case_id = s.case_id
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (l.employee_id = ANY(p_employees) OR s.employee_id = ANY(p_employees)) AND s.work_date = ANY(p_dates)
  )
$$;


-- The roster changes a case makes once approved: a swap's exchanged days, or each 代班人 taking their shift, by date;
-- none for anything else.
CREATE OR REPLACE FUNCTION hr.roster_case_changes(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(
    (SELECT hr.roster_swap_changes(w.days) FROM hr.shift_swap AS w WHERE w.case_id = p_case),
    (SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'date', s.work_date, 'before', s.before_day,
        'after', s.after_day) ORDER BY s.work_date)
      FROM hr.leave_substitute AS s WHERE s.case_id = p_case),
    '[]'::jsonb)
$$;


-- One leave request as a card in 主管簽核, with its kind and its 代班人 (each once, by the first shift they cover).
CREATE OR REPLACE FUNCTION hr.leave_request_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', 'leave', 'caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no,
    'unit', d.name, 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at, 'minutes', l.minutes,
    'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id), 'submittedAt', a.submitted_at, 'closedAt', a.closed_at,
    'status', a.status,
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


-- One leave request as p_actor may see it: the shared case view plus what was asked, or NULL. 特休 also shows the
-- applicant's balance now and, while the case is open, the balance left once it is approved. substitutes lists each
-- shift a 代班人 covers, by date, with the colleague, whether they agreed and the change. A 代班人 who is neither the
-- applicant nor on a manager step sees the dates, the shifts and the route, not the type, the reasons or 特休. The
-- managers on the route also see what the leave does to each person's month.
CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('leave', jsonb_build_object(
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
    'minutes', l.minutes, 'shifts', l.shifts, 'reason', CASE WHEN NOT h.hidden THEN l.reason END,
    'lateReason', CASE WHEN NOT h.hidden THEN l.late_reason END,
    'annual', CASE WHEN NOT h.hidden THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer - l.minutes END) END,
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
      EXISTS (SELECT 1 FROM hr.leave_substitute AS s WHERE s.case_id = l.case_id AND s.employee_id = p_actor)
        AND l.employee_id <> p_actor AND NOT r.managing AS hidden
  ) AS h
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$$;


-- Each roster day says whether it comes from an effective version; an effective day that an approved 調班 or 代班
-- changed also says which case (the latest one when several did), the people it concerned and the managers who
-- approved it, so the roster pages can mark it and open the case. Each 代班人 of a leave marks the day they covered.
-- The rest is as in 20261204165015.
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
      SELECT a.case_id,a.closed_at,'substitute',jsonb_build_array(l.employee_id,x.employee_id),x.employee_id,x.work_date
      FROM hr.leave_substitute AS x JOIN hr.leave_request AS l ON l.case_id=x.case_id
      JOIN hr.approval_case AS a ON a.case_id=x.case_id
      WHERE a.status='approved'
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


-- What an employee does for 調班 on the 請假/調班 page: find colleagues for a date, the dates a colleague can swap,
-- preview and send a swap (again after a return), and agree or decline when a colleague asked them, a 代班人 of a
-- leave included. The 代班人 of a leave are chosen in the leave's quote. p_switch is the identity switch an
-- administrator acts through.
CREATE OR REPLACE FUNCTION hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
  END IF;

  IF operation = 'swapPeople' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    -- Colleagues on an effective roster that month, without their rosters.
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
      WHERE e.employment_status = 'active' AND e.employee_id <> p_actor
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
      v_case := hr.approval_case_open(p_actor, 'shift_swap', v_previous, p_switch, ARRAY[v_target]);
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
      AND a.case_type IN ('leave', 'shift_swap');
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
$$;


-- What an employee does on the 請假/調班 page: list a month with their swaps, what waits for their confirmation and the
-- days a leave can start or end on, see the hours a leave would take with the colleagues who could cover each shift
-- (and whether the ones chosen can), preview the route, send a leave (again after a return), withdraw one until a
-- manager approves, and open one. 調班 actions go to hr.shift_swap_request. p_switch is the identity switch an
-- administrator acts through, recorded on the case and its events.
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
      -- Leave starting in the month and swaps with either date in it; the assignee is whoever the case waits for:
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
              'minutes', l.minutes, 'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id)) AS item
          FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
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
      -- 調班 and 代班 waiting for this employee to agree; a 代班人 is not told the type or the reason of the leave, and
      -- sees only the shifts they would take.
      'confirmations', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text,
          'kind', CASE a.case_type WHEN 'shift_swap' THEN 'swap' ELSE 'substitute' END,
          'applicant', jsonb_build_object('name', e.name, 'unit', d.name), 'submittedAt', a.submitted_at,
          'reason', w.reason, 'changes', hr.roster_change_labels(CASE WHEN a.case_type = 'leave' THEN (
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
    -- The page before 逐班代班人 named one 代班人 for the whole leave; sent now it would be lost, so it is refused.
    IF p_request ? 'substituteId' THEN
      RETURN hr.roster_approval_error(409, '頁面已更新，請重新整理後再試。');
    END IF;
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
        || jsonb_build_object('late', v_starts < statement_timestamp(), 'substitutes', CASE WHEN v_covers IS NOT NULL
          THEN jsonb_build_object('changes', hr.roster_change_labels(v_changes), 'problems', v_problems) END);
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
    IF hr.roster_case_busy(ARRAY[p_actor],
      ARRAY(SELECT (s->>'date')::date FROM jsonb_array_elements(v_quote->'shifts') AS s), NULL) THEN
      RETURN hr.roster_approval_error(409, '這班已有處理中的調班或代班申請。');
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
      late_reason)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late);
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


-- The single 代班人 columns go once nothing reads them.
DROP INDEX hr.ix_leave_request_substitute;
ALTER TABLE hr.leave_request
  DROP CONSTRAINT leave_request_substitute_shift_check,
  DROP CONSTRAINT leave_request_substitute_days_check,
  DROP CONSTRAINT leave_request_substitute_self_check,
  DROP COLUMN substitute_days,
  DROP COLUMN substitute_employee_id;

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'FUNCTION hr.approval_case_open(integer, text, bigint, bigint, integer[])',
    'FUNCTION hr.substitute_plan(integer, jsonb, integer, timestamptz, timestamptz)',
    'FUNCTION hr.approval_case_review(integer, bigint, text, integer, text, text, bigint)',
    'FUNCTION hr.approval_case_view(integer, bigint)',
    'FUNCTION hr.roster_case_busy(integer[], date[], bigint)',
    'FUNCTION hr.roster_case_changes(bigint)',
    'FUNCTION hr.leave_request_card(bigint)',
    'FUNCTION hr.leave_request_detail(integer, bigint)',
    'FUNCTION hr.roster_workspace_draft(integer, date, jsonb)',
    'FUNCTION hr.shift_swap_request(integer, jsonb, bigint)',
    'FUNCTION hr.leave_request_request(integer, jsonb, bigint)',
    'TABLE hr.leave_substitute'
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
