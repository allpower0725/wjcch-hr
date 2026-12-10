SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 補打卡: an employee asks to correct the clock-in, the clock-out or both of one shift, and the request climbs the same
-- manager route as the roster before it changes how 我的打卡紀錄 judges that shift.
-- * The cases run on new shared approval tables (case, step, event) so later request types (leave, shift swaps) reuse
--   one set of rules; rosters keep their own tables untouched.
-- * The route starts from the applicant's own unit, skips the applicant's own step, merges steps held by one person and
--   always reaches the hospital, exactly as hr.approval_resolve_route decides for rosters.
-- * No existing table changes and no row is written. Three functions are replaced: hr.attendance_shifts (judging),
--   hr.roster_review_access (the 主管簽核 card) and hr.admin_identity_switch_request (acting as another employee).

-- Shared approval cases.
CREATE TABLE hr.approval_case (
  case_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_type text NOT NULL CHECK (case_type IN ('punch_correction')),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  -- The unit the route started from, kept because the applicant may move later.
  department_id integer NOT NULL REFERENCES hr.department(department_id),
  initiator_role text NOT NULL CHECK (initiator_role IN ('employee', 'head', 'acting', 'deputy')),
  status text NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted', 'approved', 'returned', 'rejected', 'withdrawn')),
  submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  closed_at timestamptz,
  block_reason text CHECK (char_length(block_reason) <= 200),
  -- A returned case corrected and sent again; each case is sent again at most once.
  previous_case_id bigint UNIQUE REFERENCES hr.approval_case(case_id),
  -- Set when an administrator sent the case while acting as the employee.
  switch_id bigint REFERENCES hr.admin_identity_switch(switch_id),
  CHECK ((status = 'submitted') = (closed_at IS NULL)),
  CHECK (closed_at >= submitted_at),
  CHECK (previous_case_id <> case_id)
);

CREATE TABLE hr.approval_case_step (
  case_id bigint NOT NULL REFERENCES hr.approval_case(case_id),
  position integer NOT NULL CHECK (position > 0),
  employee_id integer REFERENCES hr.employee(employee_id),
  department_ids integer[] NOT NULL CHECK (cardinality(department_ids) > 0),
  hospital_role text CHECK (hospital_role IN ('head', 'deputy')),
  action text NOT NULL CHECK (action IN ('approve', 'notify', 'decide')),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'returned', 'rejected', 'notified')),
  PRIMARY KEY (case_id, position),
  -- Only a hospital step may wait without a person; the case then carries a block reason.
  CONSTRAINT approval_case_step_assignee_check
    CHECK (employee_id IS NOT NULL OR action = 'notify' OR (1 = ANY(department_ids) AND status = 'waiting')),
  -- The last step below the hospital decides whether the hospital approves or is only told.
  CONSTRAINT approval_case_step_decision_check
    CHECK (action <> 'decide' OR (1 = ANY(department_ids) AND status = 'waiting'))
);

CREATE TABLE hr.approval_case_event (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id bigint NOT NULL REFERENCES hr.approval_case(case_id),
  position integer,
  actor_id integer NOT NULL REFERENCES hr.employee(employee_id),
  action text NOT NULL CHECK (action IN ('submit', 'withdraw', 'approve', 'return', 'reject', 'effective', 'notify')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  reason text CHECK (char_length(reason) <= 500),
  switch_id bigint REFERENCES hr.admin_identity_switch(switch_id),
  FOREIGN KEY (case_id, position) REFERENCES hr.approval_case_step(case_id, position)
);

CREATE INDEX ix_approval_case_employee ON hr.approval_case(employee_id, submitted_at);
CREATE INDEX ix_approval_case_step_employee ON hr.approval_case_step(employee_id, case_id);
CREATE INDEX ix_approval_case_event_case ON hr.approval_case_event(case_id, event_id);
CREATE INDEX ix_approval_case_event_actor ON hr.approval_case_event(actor_id, created_at);

ALTER TABLE hr.approval_case ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr.approval_case_step ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr.approval_case_event ENABLE ROW LEVEL SECURITY;

-- The route of a personal request: the applicant's unit, their own lowest role on that path, and the steps
-- hr.approval_resolve_route builds. The hospital person is the applicant only when they hold a hospital assignment.
CREATE FUNCTION hr.approval_personal_route(p_employee integer, p_case_type text)
RETURNS TABLE(department_id integer, initiator_role text, reason text, hospital_person integer, hospital_role text,
  hospital_action text, lower_steps jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.department_id,
    coalesce((
      SELECT m.role FROM hr.roster_approval_path(e.department_id) AS p
      JOIN hr.approval_active_assignments() AS m USING (department_id)
      WHERE m.employee_id = e.employee_id ORDER BY p.depth, m.manager_id LIMIT 1
    ), 'employee'),
    r.reason, r.hospital_person, r.hospital_role, r.hospital_action, r.lower_steps
  FROM hr.employee AS e
  CROSS JOIN LATERAL hr.approval_resolve_route(e.department_id, e.employee_id,
    CASE WHEN EXISTS (
      SELECT 1 FROM hr.approval_active_assignments() AS m WHERE m.department_id = 1 AND m.employee_id = e.employee_id
    ) THEN 1 END, p_case_type) AS r
  WHERE e.employee_id = p_employee AND e.department_id IS NOT NULL
$$;

-- Opens a case on the applicant's current route: the steps below the hospital approve in order, and the hospital
-- step either approves (no step below it) or waits for the last step below it to decide.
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

-- Whether approving the step at p_position also chooses the hospital action: no step waits between it and the
-- hospital step that still has to decide.
CREATE FUNCTION hr.approval_case_needs_hospital_action(p_case bigint, p_position integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.approval_case_step AS terminal
    WHERE terminal.case_id = p_case AND terminal.action = 'decide' AND terminal.position > p_position
      AND NOT EXISTS (
        SELECT 1 FROM hr.approval_case_step AS later
        WHERE later.case_id = p_case AND later.position > p_position AND later.position < terminal.position
          AND later.action = 'approve' AND later.status = 'waiting'
      )
  )
$$;

-- Withdraw, approve, return or reject a shared case with the roster's rules: only the person on the current step,
-- while their assignment still holds; the last step below the hospital chooses whether the hospital approves or is
-- told, and approves for the hospital too when it is the same person. The case row is locked, so a step sent twice
-- at once (LINE and a browser) takes effect once.
CREATE FUNCTION hr.approval_case_review(p_actor integer, p_case bigint, p_action text, p_position integer,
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

-- One case as p_actor may see it, or NULL. The applicant always sees it; a person on the route once the case reaches
-- their step or after they acted on it; the hospital recipient of a notice once it was delivered.
CREATE FUNCTION hr.approval_case_view(p_actor integer, p_case bigint)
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

-- 補打卡 content: one case corrects the clock-in, the clock-out or both of one shift.
CREATE TABLE hr.punch_correction (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  work_date date NOT NULL,
  -- The day as 我的打卡紀錄 judged it when the case was sent: the shift with both ends, and that day's punches.
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  shift_start timestamptz NOT NULL,
  shift_end timestamptz NOT NULL,
  in_at timestamptz,
  out_at timestamptz,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
  CHECK (shift_end > shift_start),
  CHECK (in_at IS NOT NULL OR out_at IS NOT NULL),
  CHECK (in_at >= shift_start - interval '2 hours' AND in_at < shift_end),
  CHECK (out_at > shift_start AND out_at <= shift_end + interval '4 hours'),
  CHECK (in_at < out_at),
  CHECK (date_trunc('minute', in_at) = in_at AND date_trunc('minute', out_at) = out_at)
);
CREATE INDEX ix_punch_correction_employee ON hr.punch_correction(employee_id, work_date);
ALTER TABLE hr.punch_correction ENABLE ROW LEVEL SECURITY;

-- Each work day of one employee with the ends that can still be corrected: a late clock-in as soon as it shows, a
-- missing clock-in and an early or missing clock-out once the shift is judged, never an end already covered by a case
-- that is being approved or was approved. pending maps an end to the case being approved for it.
CREATE FUNCTION hr.punch_correction_state(p_employee integer, p_from date, p_to date)
RETURNS TABLE(work_date date, day jsonb, apply text[], pending jsonb, approved text[])
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH days AS (
    SELECT (d->>'date')::date AS work_date, d AS day
    FROM jsonb_array_elements(hr.attendance_shifts(p_employee, p_from, p_to)->'days') AS d
    WHERE d->'shift'->>'kind' = 'work' AND d->'shift' ? 'in' AND d->'shift' ? 'out'
  ), cases AS (
    SELECT c.work_date, a.case_id, a.status, e.endpoint
    FROM hr.punch_correction AS c
    JOIN hr.approval_case AS a USING (case_id)
    CROSS JOIN LATERAL (VALUES ('in', c.in_at), ('out', c.out_at)) AS e(endpoint, moment)
    WHERE c.employee_id = p_employee AND c.work_date BETWEEN p_from AND p_to
      AND a.status IN ('submitted', 'approved') AND e.moment IS NOT NULL
  )
  SELECT d.work_date, d.day,
    ARRAY(
      SELECT e.endpoint FROM (VALUES (1, 'in'), (2, 'out')) AS e(n, endpoint)
      WHERE CASE e.endpoint
          WHEN 'in' THEN d.day->'shift'->'in'->>'state' IN ('late', 'missing')
          ELSE d.day->'shift'->>'phase' = 'closed' AND d.day->'shift'->'out'->>'state' IN ('early', 'missing')
        END
        AND NOT coalesce((d.day->'shift'->e.endpoint->>'corrected')::boolean, false)
        AND NOT EXISTS (SELECT 1 FROM cases AS c WHERE c.work_date = d.work_date AND c.endpoint = e.endpoint)
      ORDER BY e.n
    ),
    coalesce((SELECT jsonb_object_agg(c.endpoint, c.case_id::text) FROM cases AS c
      WHERE c.work_date = d.work_date AND c.status = 'submitted'), '{}'::jsonb),
    ARRAY(SELECT c.endpoint FROM cases AS c WHERE c.work_date = d.work_date AND c.status = 'approved'
      ORDER BY c.endpoint)
  FROM days AS d
$$;

-- One punch correction as p_actor may see it: the shared case view plus what was asked, or NULL.
CREATE FUNCTION hr.punch_correction_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('correction', jsonb_build_object('date', c.work_date,
    'shift', c.snapshot->'shift', 'punches', coalesce(c.snapshot->'punches', '[]'::jsonb),
    'inAt', c.in_at, 'outAt', c.out_at, 'reason', c.reason))
  FROM hr.punch_correction AS c
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, c.case_id) AS body) AS v
  WHERE c.case_id = p_case AND v.body IS NOT NULL
$$;

-- What an employee does on the 補打卡 page: list a month (this or last), preview the route, send a correction (again
-- after a return), withdraw one before anyone acted, and open one. p_switch is the identity switch an administrator
-- acts through, recorded on the case and its events.
CREATE FUNCTION hr.punch_correction_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
            'blockReason', a.block_reason) ORDER BY a.submitted_at DESC, a.case_id DESC)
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
    IF v_in IS NULL AND v_out IS NULL THEN
      RETURN hr.roster_approval_error(422, '請選擇要補打卡的上班或下班。');
    END IF;
    v_note := btrim(p_request->>'reason', E' \t\r\n\u3000');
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
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '這天沒有需要補打卡的上班班次。'); END IF;
    FOREACH v_end IN ARRAY ARRAY['in', 'out'] LOOP
      CONTINUE WHEN (v_end = 'in' AND v_in IS NULL) OR (v_end = 'out' AND v_out IS NULL);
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
        RETURN hr.roster_approval_error(422, '這一端沒有需要補打卡的問題。');
      END IF;
    END LOOP;

    v_starts := (v_state.day->'shift'->>'start')::timestamptz;
    v_ends := (v_state.day->'shift'->>'end')::timestamptz;
    IF v_in < v_starts - interval '2 hours' OR v_in >= v_ends THEN
      RETURN hr.roster_approval_error(422, '上班時間要在班次開始前 2 小時到班次結束之間。');
    END IF;
    IF v_out <= v_starts OR v_out > v_ends + interval '4 hours' THEN
      RETURN hr.roster_approval_error(422, '下班時間要在班次開始後到班次結束後 4 小時之間。');
    END IF;
    IF v_in >= v_out THEN RETURN hr.roster_approval_error(422, '上班時間要早於下班時間。'); END IF;
    IF greatest(v_in, v_out) > statement_timestamp() THEN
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
$$;

-- The 補打卡 page of the signed-in employee.
CREATE FUNCTION hr.my_punch_corrections(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.punch_correction_request(viewer, p_request, NULL);
END;
$$;

-- One punch correction as a card in 主管簽核: who asked, for which shift, what they asked for and where it stands.
CREATE FUNCTION hr.punch_correction_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'date', c.work_date, 'shift', c.snapshot->'shift', 'inAt', c.in_at, 'outAt', c.out_at,
    'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.punch_correction AS c ON c.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

-- What a manager does in 主管簽核 for punch corrections: the cases waiting on them, the notices delivered to them and
-- what they handled in the last 30 days; one case; and approving, returning or rejecting it.
CREATE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
BEGIN
  IF operation = 'approvalInbox' THEN
    IF p_request->>'type' IS DISTINCT FROM 'punch_correction' THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(a.case_id) ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = 'punch_correction' AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action = 'approve' AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(a.case_id) ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = 'punch_correction' AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(r.case_id) ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = 'punch_correction'
          GROUP BY ev.case_id
        ) AS r
      ), '[]'::jsonb));
  END IF;

  IF operation IN ('approvalCase', 'approvalReview') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'approvalCase' THEN
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件補打卡申請。'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE case_id = v_case AND case_type = 'punch_correction') THEN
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
    RETURN hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
      p_request->>'reason', p_request->>'hospitalAction', p_switch);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查簽核操作。');
END;
$$;

-- 主管簽核 of the signed-in employee.
CREATE FUNCTION hr.my_approval_cases(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.approval_case_request(viewer, p_request, NULL);
END;
$$;

-- The 主管簽核 card also shows for someone whose only work there is a punch correction waiting on them or a notice
-- delivered to them; the roster conditions stay as they were.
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

-- 我的打卡紀錄 judges a shift with its approved corrections and marks the ends a correction is being approved for.
CREATE OR REPLACE FUNCTION hr.attendance_shifts(p_employee integer, p_from date, p_to date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH person AS (
    SELECT e.employee_id, e.attendance_required,
      greatest(p_from, e.hire_date) AS first_day, least(p_to, e.resign_date) AS last_day
    FROM hr.employee AS e
    WHERE e.employee_id = p_employee
  ), account AS (
    SELECT m.punch_device_id, m.device_user_no
    FROM hr.employee_device_mapping AS m
    WHERE m.employee_id = p_employee
  ), sync AS (
    -- The time up to which every active device holding one of the employee's accounts has reported; none without such
    -- a device, and the beginning of time while one of them has never reported.
    SELECT EXISTS (SELECT 1 FROM account) AS has_account,
      (SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_and(d.last_seen_at IS NOT NULL) THEN min(d.last_seen_at)
          ELSE '-infinity' END
        FROM hr.punch_device AS d
        WHERE d.is_active AND d.punch_device_id IN (SELECT a.punch_device_id FROM account AS a)) AS synced_at
  ), fix AS (
    -- 補打卡 by the work date of the shift it corrects: the approved time of each end, and the case still being approved
    -- for it. Cases on a date that is no longer a work day find no shift and change nothing.
    SELECT c.work_date,
      (array_agg(c.in_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.in_at IS NOT NULL))[1] AS in_at,
      (array_agg(c.out_at ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'approved' AND c.out_at IS NOT NULL))[1]
        AS out_at,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.in_at IS NOT NULL))[1]
        AS in_case,
      (array_agg(a.case_id ORDER BY a.case_id DESC) FILTER (WHERE a.status = 'submitted' AND c.out_at IS NOT NULL))[1]
        AS out_case
    FROM hr.punch_correction AS c
    JOIN hr.approval_case AS a ON a.case_id = c.case_id
    CROSS JOIN person AS p
    WHERE c.employee_id = p_employee AND c.work_date BETWEEN p.first_day AND p.last_day
      AND a.status IN ('submitted', 'approved')
    GROUP BY c.work_date
  ), roster AS (
    -- One day beyond each end of the range as well, so a neighbouring shift keeps its own punches.
    SELECT DISTINCT ON (d.work_date) d AS roster_row, d.roster_day_id, d.work_date, d.day_kind, d.shift_code,
      t.name::text AS shift_name
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    CROSS JOIN person AS p
    WHERE d.employee_id = p_employee AND v.status = 'effective'
      AND d.work_date BETWEEN p.first_day - 1 AND p.last_day + 1
    ORDER BY d.work_date, v.effective_at DESC, v.version_id DESC
  ), shift AS (
    SELECT r.roster_day_id, r.work_date, r.day_kind, r.shift_code, r.shift_name, g.segments, g.starts_at, g.ends_at
    FROM roster AS r
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('start', s.starts_at, 'end', s.ends_at) ORDER BY s.segment_no) AS segments,
        min(s.starts_at) AS starts_at, max(s.ends_at) AS ends_at
      FROM hr.roster_day_segments(r.roster_row) AS s
      WHERE r.day_kind = 'work'
    ) AS g
  ), timed AS (
    SELECT s.roster_day_id, s.work_date, s.starts_at, s.ends_at,
      lag(s.ends_at) OVER w AS previous_end, lead(s.starts_at) OVER w AS next_start
    FROM shift AS s
    CROSS JOIN person AS p
    WHERE s.starts_at IS NOT NULL AND p.attendance_required
    WINDOW w AS (ORDER BY s.starts_at)
  ), window_ AS (
    SELECT t.roster_day_id, t.work_date, t.starts_at, t.ends_at,
      -- Where the windows of neighbouring shifts overlap, a punch in the overlap goes to the nearer shift.
      CASE WHEN t.previous_end IS NULL THEN t.starts_at - interval '2 hours'
        ELSE greatest(t.starts_at - interval '2 hours',
          least(t.previous_end + interval '4 hours', t.previous_end + (t.starts_at - t.previous_end) / 2))
      END AS opens_at,
      CASE WHEN t.next_start IS NULL THEN t.ends_at + interval '4 hours'
        ELSE least(t.ends_at + interval '4 hours',
          greatest(t.next_start - interval '2 hours', t.ends_at + (t.next_start - t.ends_at) / 2))
      END AS closes_at,
      t.ends_at + interval '30 minutes' AS judged_at,
      t.starts_at + (t.ends_at - t.starts_at) / 2 AS middle
    FROM timed AS t
  ), punch AS (
    SELECT r.raw_punch_id, r.punched_at, w.roster_day_id, w.work_date
    FROM hr.raw_punch AS r
    JOIN account AS a ON a.punch_device_id = r.punch_device_id AND a.device_user_no = r.device_user_no
    CROSS JOIN person AS p
    LEFT JOIN window_ AS w ON r.punched_at >= w.opens_at AND r.punched_at < w.closes_at
    WHERE r.punched_at >= (p.first_day - 2)::timestamp AT TIME ZONE 'Asia/Taipei'
      AND r.punched_at < (p.last_day + 3)::timestamp AT TIME ZONE 'Asia/Taipei'
  ), claimed AS (
    SELECT w.roster_day_id, w.work_date, w.starts_at, w.ends_at, w.middle, c.n, c.first_at, c.last_at, c.first_id, c.last_id,
      date_trunc('minute', c.first_at) AS first_min, date_trunc('minute', c.last_at) AS last_min,
      CASE WHEN now() < w.starts_at THEN 'upcoming' WHEN now() < w.judged_at THEN 'open'
        WHEN y.synced_at < w.judged_at THEN 'syncing' ELSE 'closed' END AS phase
    FROM window_ AS w
    CROSS JOIN sync AS y
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, min(u.punched_at) AS first_at, max(u.punched_at) AS last_at,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at, u.raw_punch_id))[1] AS first_id,
        (array_agg(u.raw_punch_id ORDER BY u.punched_at DESC, u.raw_punch_id DESC))[1] AS last_id
      FROM punch AS u
      WHERE u.roster_day_id = w.roster_day_id
    ) AS c
  ), paired AS (
    SELECT c.*,
      CASE WHEN c.n = 0 OR c.first_min >= c.ends_at THEN NULL
        WHEN c.n = 1 AND c.first_min > c.starts_at THEN CASE WHEN c.first_min < c.middle THEN c.first_id END
        ELSE c.first_id
      END AS in_id,
      CASE WHEN c.n = 0 OR c.last_min <= c.starts_at THEN NULL
        WHEN c.n = 1 AND c.last_min < c.ends_at THEN CASE WHEN c.last_min >= c.middle THEN c.last_id END
        WHEN c.phase <> 'closed' THEN CASE WHEN c.last_min >= c.ends_at THEN c.last_id END
        ELSE c.last_id
      END AS out_id
    FROM claimed AS c
  ), judged AS (
    -- An approved correction decides its end; the punch judged for that end before becomes an extra punch.
    SELECT p.roster_day_id, p.phase,
      CASE WHEN f.in_at IS NULL THEN p.in_id END AS in_id,
      CASE WHEN f.out_at IS NULL THEN p.out_id END AS out_id,
      CASE
        WHEN f.in_at IS NOT NULL THEN jsonb_build_object('at', f.in_at, 'corrected', true,
          'punchedAt', CASE WHEN p.in_id IS NOT NULL THEN p.first_at END,
          'state', CASE WHEN f.in_at > p.starts_at THEN 'late' ELSE 'ok' END,
          'minutes', CASE WHEN f.in_at > p.starts_at THEN extract(epoch FROM f.in_at - p.starts_at)::integer / 60 END)
        WHEN p.in_id IS NOT NULL THEN jsonb_build_object('at', p.first_at,
          'state', CASE WHEN p.first_min > p.starts_at THEN 'late' ELSE 'ok' END,
          'minutes', CASE WHEN p.first_min > p.starts_at THEN extract(epoch FROM p.first_min - p.starts_at)::integer / 60 END)
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END || CASE WHEN f.in_case IS NOT NULL THEN jsonb_build_object('pendingCaseId', f.in_case::text)
        ELSE '{}'::jsonb END AS clock_in,
      CASE
        WHEN f.out_at IS NOT NULL THEN jsonb_build_object('at', f.out_at, 'corrected', true,
          'punchedAt', CASE WHEN p.out_id IS NOT NULL THEN p.last_at END,
          'state', CASE WHEN f.out_at < p.ends_at THEN 'early' ELSE 'ok' END,
          'minutes', CASE WHEN f.out_at < p.ends_at THEN extract(epoch FROM p.ends_at - f.out_at)::integer / 60 END)
        WHEN p.out_id IS NOT NULL THEN jsonb_build_object('at', p.last_at,
          'state', CASE WHEN p.last_min < p.ends_at THEN 'early' ELSE 'ok' END,
          'minutes', CASE WHEN p.last_min < p.ends_at THEN extract(epoch FROM p.ends_at - p.last_min)::integer / 60 END)
        ELSE jsonb_build_object('state', CASE p.phase WHEN 'closed' THEN CASE WHEN y.has_account THEN 'missing'
          ELSE 'no_account' END WHEN 'syncing' THEN 'syncing' ELSE 'pending' END)
      END || CASE WHEN f.out_case IS NOT NULL THEN jsonb_build_object('pendingCaseId', f.out_case::text)
        ELSE '{}'::jsonb END AS clock_out
    FROM paired AS p
    CROSS JOIN sync AS y
    LEFT JOIN fix AS f ON f.work_date = p.work_date
  ), day_shift AS (
    SELECT s.work_date AS on_date, jsonb_strip_nulls(jsonb_build_object('kind', s.day_kind, 'code', s.shift_code,
        'name', s.shift_name, 'segments', s.segments, 'start', s.starts_at, 'end', s.ends_at, 'phase', j.phase,
        'in', j.clock_in, 'out', j.clock_out)) AS shift
    FROM shift AS s
    LEFT JOIN judged AS j ON j.roster_day_id = s.roster_day_id
  ), day_punch AS (
    SELECT coalesce(u.work_date, (u.punched_at AT TIME ZONE 'Asia/Taipei')::date) AS on_date,
      jsonb_agg(jsonb_build_object('at', u.punched_at,
        'role', CASE u.raw_punch_id WHEN j.in_id THEN 'in' WHEN j.out_id THEN 'out' ELSE 'extra' END)
        ORDER BY u.punched_at, u.raw_punch_id) AS punches
    FROM punch AS u
    LEFT JOIN judged AS j ON j.roster_day_id = u.roster_day_id
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'hasAccount', y.has_account,
    'exempt', NOT p.attendance_required,
    'syncedAt', CASE WHEN isfinite(y.synced_at) THEN y.synced_at END,
    'days', coalesce((
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('date', d.on_date, 'shift', s.shift,
          'punches', coalesce(u.punches, '[]'::jsonb))) ORDER BY d.on_date)
      FROM (SELECT on_date FROM day_shift UNION SELECT on_date FROM day_punch) AS d
      LEFT JOIN day_shift AS s ON s.on_date = d.on_date
      LEFT JOIN day_punch AS u ON u.on_date = d.on_date
      WHERE d.on_date BETWEEN p.first_day AND p.last_day), '[]'::jsonb))
  FROM person AS p
  CROSS JOIN sync AS y
$$;

-- The identity switch also opens 補打卡 and the punch corrections of 主管簽核 as the target, and sends, withdraws and
-- reviews them as the target while recording the switch; everything else is as in 20261210130000.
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
    'withdraw','approve','return','reject','returnMember','correctionSubmit','correctionWithdraw','approvalReview');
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

-- Only the web server reaches the new tables, through the two SECURITY DEFINER entries.
DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.approval_case', 'TABLE hr.approval_case_step', 'TABLE hr.approval_case_event', 'TABLE hr.punch_correction',
    'FUNCTION hr.approval_personal_route(integer, text)',
    'FUNCTION hr.approval_case_open(integer, text, bigint, bigint)',
    'FUNCTION hr.approval_case_needs_hospital_action(bigint, integer)',
    'FUNCTION hr.approval_case_review(integer, bigint, text, integer, text, text, bigint)',
    'FUNCTION hr.approval_case_view(integer, bigint)',
    'FUNCTION hr.punch_correction_state(integer, date, date)',
    'FUNCTION hr.punch_correction_detail(integer, bigint)',
    'FUNCTION hr.punch_correction_request(integer, jsonb, bigint)',
    'FUNCTION hr.punch_correction_card(bigint)',
    'FUNCTION hr.approval_case_request(integer, jsonb, bigint)',
    'FUNCTION hr.my_punch_corrections(bytea, jsonb)',
    'FUNCTION hr.my_approval_cases(bytea, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_punch_corrections(bytea, jsonb), hr.my_approval_cases(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
