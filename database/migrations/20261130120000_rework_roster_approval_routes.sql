SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

ALTER TABLE hr.approval_policy
  ALTER COLUMN hospital_action DROP NOT NULL,
  ADD COLUMN hospital_manager_id integer REFERENCES hr.department_manager(department_manager_id) ON DELETE RESTRICT;

ALTER TABLE hr.roster_approval_case
  ADD COLUMN initiated_by integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  ADD COLUMN initiator_role text CHECK (initiator_role IN ('employee','head','acting','deputy')),
  ADD CONSTRAINT roster_approval_case_initiator_check
    CHECK ((initiated_by IS NULL) = (initiator_role IS NULL));

ALTER TABLE hr.roster_approval_step
  DROP CONSTRAINT roster_approval_step_action_check,
  DROP CONSTRAINT roster_approval_step_check,
  ADD CONSTRAINT roster_approval_step_action_check CHECK (action IN ('approve','notify','decide')),
  ADD CONSTRAINT roster_approval_step_decision_check
    CHECK (action <> 'decide' OR (1=ANY(department_ids) AND status='waiting')),
  ADD CONSTRAINT roster_approval_step_assignee_check CHECK (
    employee_id IS NOT NULL OR action='notify' OR (1=ANY(department_ids) AND status='waiting')
  );

CREATE FUNCTION hr.approval_active_assignments()
RETURNS TABLE(manager_id integer, department_id integer, employee_id integer, role text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT m.department_manager_id,m.department_id,m.employee_id,m.role::text
  FROM hr.department_manager AS m
  JOIN hr.employee AS e USING(employee_id)
  JOIN hr.department AS d ON d.department_id=m.department_id
  CROSS JOIN (SELECT (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date AS today) AS calendar
  WHERE d.is_active AND e.employment_status='active'
    AND ((m.department_id=1 AND m.role IN ('head','deputy')) OR
         (m.department_id<>1 AND m.role IN ('head','acting')))
    AND (m.start_date IS NULL OR m.start_date<=calendar.today)
    AND (m.end_date IS NULL OR m.end_date>=calendar.today)
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_managers()
RETURNS TABLE(department_id integer, employee_id integer, role text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT m.department_id,m.employee_id,m.role FROM hr.approval_active_assignments() AS m
$$;

CREATE FUNCTION hr.approval_hospital_candidate(p_unit integer,p_case_type text,p_root_actor integer)
RETURNS TABLE(employee_id integer, role text, reason text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  policy hr.approval_policy%ROWTYPE;
  selected integer;
BEGIN
  SELECT * INTO policy FROM hr.approval_policy WHERE department_id=p_unit AND case_type=p_case_type;
  IF p_root_actor IS NOT NULL THEN
    SELECT m.manager_id INTO selected FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=1 AND m.employee_id=p_root_actor
    ORDER BY (m.role='head') DESC,m.manager_id LIMIT 1;
  ELSIF policy.hospital_manager_id IS NOT NULL THEN
    SELECT m.manager_id INTO selected FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=1 AND m.manager_id=policy.hospital_manager_id;
    IF selected IS NULL THEN reason:='院級承接指派已失效，請重新確認。'; END IF;
  ELSE
    SELECT CASE WHEN count(DISTINCT m.employee_id)=1 THEN min(m.manager_id) END INTO selected
    FROM hr.approval_active_assignments() AS m WHERE m.department_id=1
      AND (policy.hospital_role IS NULL OR m.role=policy.hospital_role);
    IF selected IS NULL AND policy.hospital_role IS NOT NULL THEN
      reason:='既有院級設定找不到唯一有效承接人，請重新確認。';
    END IF;
  END IF;
  IF selected IS NULL THEN
    reason:=coalesce(reason,'院級承接人待分派，已列入管理者待處理。');
  ELSE
    SELECT m.employee_id,m.role INTO employee_id,role
    FROM hr.approval_active_assignments() AS m WHERE m.manager_id=selected;
  END IF;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION hr.approval_resolve_route(p_unit integer,p_initiator integer,p_initiator_department integer,p_case_type text)
RETURNS TABLE(reason text,hospital_person integer,hospital_role text,hospital_action text,lower_steps jsonb,hospital_reason text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  SELECT c.employee_id,c.role,c.reason INTO hospital_person,hospital_role,hospital_reason
  FROM hr.approval_hospital_candidate(p_unit,p_case_type,
    CASE WHEN p_unit=1 AND p_initiator_department=1 THEN p_initiator END) AS c;
  IF NOT EXISTS (SELECT 1 FROM hr.roster_approval_path(p_unit) AS p WHERE p.department_id=1) THEN
    reason:='組織路徑未連到院級，需由管理者處理。';
  ELSIF EXISTS (
    SELECT 1 FROM hr.roster_approval_path(p_unit) AS p
    JOIN hr.approval_active_assignments() AS m USING(department_id)
    WHERE p.department_id<>1 GROUP BY p.department_id HAVING count(*)>1
  ) THEN reason:='有簽核層級存在多位有效主管，需由管理者處理。';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('employee_id',s.person,'department_ids',s.ids)
    ORDER BY (s.person IS NOT DISTINCT FROM hospital_person),s.level),'[]')
    INTO lower_steps
  FROM (
    SELECT m.employee_id AS person,min(p.depth) AS level,array_agg(p.department_id ORDER BY p.depth) AS ids
    FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
    WHERE p.department_id<>1 AND m.employee_id IS DISTINCT FROM p_initiator
    GROUP BY m.employee_id
  ) AS s;
  IF jsonb_array_length(lower_steps)=0 THEN
    hospital_action:='approve';
    reason:=coalesce(reason,hospital_reason);
  ELSE
    -- A dual appointee acts after other lower signers so one signature can also cover the hospital approval.
    hospital_action:='decide';
  END IF;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION hr.roster_approval_context(p_unit integer,p_actor integer)
RETURNS TABLE(sender integer,initiator_department integer,initiator_role text,reason text,
  hospital_person integer,hospital_role text,hospital_action text,lower_steps jsonb)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  nearest record;
BEGIN
  SELECT count(*) AS n,min(m.employee_id) AS person,min(m.department_id) AS department_id,min(m.role) AS role INTO nearest
  FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
  WHERE p.department_id<>1 GROUP BY p.depth ORDER BY p.depth LIMIT 1;
  IF FOUND AND nearest.n=1 THEN
    sender:=nearest.person;
    IF p_actor=sender THEN
      initiator_department:=nearest.department_id;
      initiator_role:=nearest.role;
    END IF;
  ELSIF NOT FOUND THEN
    SELECT c.employee_id,c.role INTO sender,initiator_role
    FROM hr.approval_hospital_candidate(p_unit,'roster',CASE WHEN p_unit=1 THEN p_actor END) AS c;
    IF p_actor=sender THEN initiator_department:=1; ELSE initiator_role:=NULL; END IF;
  END IF;
  SELECT r.reason,r.hospital_person,r.hospital_role,r.hospital_action,r.lower_steps
  INTO reason,hospital_person,hospital_role,hospital_action,lower_steps
  FROM hr.approval_resolve_route(p_unit,p_actor,initiator_department,'roster') AS r;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_route(p_unit integer,p_actor integer)
RETURNS TABLE(sender integer,reason text,hospital_person integer,hospital_role text,hospital_action text,lower_steps jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT c.sender,c.reason,c.hospital_person,c.hospital_role,c.hospital_action,c.lower_steps
  FROM hr.roster_approval_context(p_unit,p_actor) AS c
$$;

CREATE FUNCTION hr.approval_preview_actors(p_unit integer)
RETURNS TABLE(id integer,name text,title text,role text,department_id integer,department text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH contexts AS (
    SELECT e.employee_id AS person,'employee'::text AS role,NULL::integer AS department_id
    FROM hr.employee AS e WHERE p_unit<>1 AND e.department_id=p_unit AND e.employment_status='active'
      AND hr.roster_approval_roster_unit(p_unit)
    UNION ALL (
      SELECT DISTINCT ON (m.employee_id,m.department_id) m.employee_id,m.role,m.department_id
      FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
      WHERE p_unit=1 OR hr.roster_approval_roster_unit(p_unit)
      ORDER BY m.employee_id,m.department_id,(m.role='head') DESC,m.manager_id
    )
  )
  SELECT e.employee_id,e.name::text,j.name::text,c.role,c.department_id,d.name::text
  FROM contexts AS c JOIN hr.employee AS e ON e.employee_id=c.person
  LEFT JOIN hr.job_title AS j USING(job_title_id)
  LEFT JOIN hr.department AS d ON d.department_id=c.department_id
  ORDER BY e.name,e.employee_id,c.department_id NULLS FIRST
$$;

CREATE FUNCTION hr.approval_preview(p_unit integer,p_initiator integer,p_initiator_department integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  initiator record;
  route record;
  steps jsonb;
BEGIN
  SELECT i.* INTO initiator
  FROM hr.approval_preview_actors(p_unit) AS i WHERE i.id=p_initiator
    AND (p_initiator_department IS NULL OR i.department_id=p_initiator_department)
  ORDER BY (i.department_id IS NULL) DESC,
    (SELECT p.depth FROM hr.roster_approval_path(p_unit) AS p WHERE p.department_id=i.department_id)
  LIMIT 1;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(422,'請選擇此單位可使用的發起身分。'); END IF;
  SELECT * INTO route FROM hr.approval_resolve_route(p_unit,initiator.id,initiator.department_id,'roster');
  SELECT jsonb_agg(jsonb_build_object(
    'position',s.position,'employee',e.name,'title',j.name,'departmentIds',s.department_ids,
    'action',s.action,'status','waiting',
    'units',(SELECT jsonb_agg(d.name ORDER BY ids.ordinality)
      FROM unnest(s.department_ids) WITH ORDINALITY AS ids(id,ordinality)
      JOIN hr.department AS d ON d.department_id=ids.id),
    'roles',(SELECT jsonb_agg(DISTINCT m.role) FROM hr.approval_active_assignments() AS m
      WHERE m.employee_id=s.employee_id AND m.department_id=ANY(s.department_ids))
  ) ORDER BY s.position) INTO steps
  FROM (
    SELECT ordered.ordinality AS position,l.employee_id,l.department_ids,'approve'::text AS action
    FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS ordered(step,ordinality)
    CROSS JOIN LATERAL jsonb_to_record(ordered.step) AS l(employee_id integer,department_ids integer[])
    UNION ALL
    SELECT jsonb_array_length(route.lower_steps)+1,route.hospital_person,ARRAY[1],route.hospital_action
  ) AS s
  LEFT JOIN hr.employee AS e USING(employee_id)
  LEFT JOIN hr.job_title AS j USING(job_title_id);
  RETURN jsonb_build_object(
    'unit',(SELECT name FROM hr.department WHERE department_id=p_unit),
    'initiator',initiator.name,'initiatorRole',initiator.role,'steps',steps,
    'blockReason',coalesce(route.reason,route.hospital_reason));
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_submit(p_actor integer,p_unit integer,p_month date,p_revision integer,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v hr.roster_version%ROWTYPE;
  route record;
  new_case bigint;
  child_name text;
  problem text;
BEGIN
  SELECT * INTO route FROM hr.roster_approval_context(p_unit,p_actor);
  IF NOT hr.roster_approval_roster_unit(p_unit) OR route.sender IS DISTINCT FROM p_actor THEN
    RETURN hr.roster_approval_error(403,'此單位須由有效責任主管或代理主管送出。');
  END IF;
  SELECT * INTO v FROM hr.roster_version
  WHERE department_id=p_unit AND month_start=p_month AND status='draft' FOR UPDATE;
  IF NOT FOUND OR v.revision IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409,'班表已變更或送出，請重新載入。');
  END IF;
  SELECT c.name INTO child_name FROM hr.roster_approval_children(p_unit,p_month) AS c WHERE c.case_id IS NULL LIMIT 1;
  IF FOUND THEN RETURN hr.roster_approval_error(409,'下層單位尚未送出：' || child_name); END IF;
  problem:=hr.roster_approval_version_issue(v.version_id);
  IF problem IS NOT NULL THEN RETURN hr.roster_approval_error(422,problem); END IF;

  UPDATE hr.roster_version SET status='submitted' WHERE version_id=v.version_id;
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,is_late,block_reason)
    VALUES (v.version_id,p_actor,p_actor,route.initiator_role,
      statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),route.reason)
    RETURNING case_id INTO new_case;
  INSERT INTO hr.roster_approval_dependency(parent_case_id,child_case_id)
    SELECT new_case,c.case_id FROM hr.roster_approval_children(p_unit,p_month) AS c;
  INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action)
    SELECT new_case,ordered.ordinality,lower_step.employee_id,lower_step.department_ids,'approve'
    FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS ordered(step,ordinality)
    CROSS JOIN LATERAL jsonb_to_record(ordered.step) AS lower_step(employee_id integer,department_ids integer[]);
  INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,hospital_role,action)
    VALUES (new_case,jsonb_array_length(route.lower_steps)+1,route.hospital_person,ARRAY[1],route.hospital_role,route.hospital_action);
  INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES (new_case,p_actor,'submit');
  RETURN jsonb_build_object('caseId',new_case::text);
END;
$$;

CREATE FUNCTION hr.roster_approval_needs_hospital_action(p_case bigint,p_position integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS(
    SELECT 1 FROM hr.roster_approval_step AS terminal
    WHERE terminal.case_id=p_case AND terminal.action='decide' AND terminal.position>p_position
      AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_step AS later
        WHERE later.case_id=p_case AND later.position>p_position
          AND later.position<terminal.position AND later.action='approve' AND later.status='waiting'
      )
  )
$$;

CREATE FUNCTION hr.roster_approval_review(
  p_actor integer,p_case bigint,p_action text,p_position integer,p_reason text,p_hospital_action text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
  v hr.roster_version%ROWTYPE;
  step hr.roster_approval_step%ROWTYPE;
  terminal hr.roster_approval_step%ROWTYPE;
  needs_choice boolean;
  combined boolean:=false;
  last_approval boolean;
  problem text;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到班表簽核案件。'); END IF;
  SELECT * INTO v FROM hr.roster_version WHERE version_id=a.version_id FOR UPDATE;
  IF v.status <> 'submitted' THEN RETURN hr.roster_approval_error(409,'案件已處理，請重新載入。'); END IF;
  IF p_action='withdraw' THEN
    IF NOT hr.roster_approval_can_withdraw(p_actor,p_case) THEN
      RETURN hr.roster_approval_error(409,'案件已有簽核動作、上層引用，或目前身分不可取回。');
    END IF;
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,true);
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES (p_case,p_actor,'withdraw');
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;

  SELECT * INTO step FROM hr.roster_approval_step
  WHERE case_id=p_case AND action='approve' AND status='waiting' ORDER BY position LIMIT 1;
  IF NOT FOUND OR step.position IS DISTINCT FROM p_position THEN
    RETURN hr.roster_approval_error(409,'目前簽核關卡已變更。');
  END IF;
  IF step.employee_id IS DISTINCT FROM p_actor OR NOT hr.roster_approval_step_active(step.employee_id,step.department_ids,step.hospital_role) THEN
    RETURN hr.roster_approval_error(403,'目前身分不可執行此關簽核。');
  END IF;
  IF a.block_reason IS NOT NULL THEN RETURN hr.roster_approval_error(409,a.block_reason); END IF;
  IF p_action IN ('return','reject') THEN
    IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422,'請填寫處理原因，最多 500 字。');
    END IF;
    UPDATE hr.roster_approval_step SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END
      WHERE case_id=p_case AND position=step.position;
    UPDATE hr.roster_version SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,p_action='return');
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason) VALUES(p_case,step.position,p_actor,p_action,p_reason);
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action IS DISTINCT FROM 'approve' THEN
    RETURN hr.roster_approval_error(400,'請檢查班表簽核動作。');
  END IF;

  IF EXISTS (
    SELECT 1 FROM hr.roster_approval_dependency AS d
    JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id JOIN hr.roster_version AS cv USING(version_id)
    WHERE d.parent_case_id=p_case AND cv.status NOT IN ('submitted','effective')
  ) THEN RETURN hr.roster_approval_error(409,'下層班表已退回或失效，請退回本案並重新送出。'); END IF;

  needs_choice:=hr.roster_approval_needs_hospital_action(p_case,step.position);
  IF needs_choice THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    SELECT * INTO STRICT terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='decide';
    combined:=p_hospital_action='approve' AND terminal.employee_id IS NOT DISTINCT FROM p_actor;
    IF combined AND NOT hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
      RETURN hr.roster_approval_error(409,'院級承接指派已失效，請由管理者處理。');
    END IF;
    last_approval:=p_hospital_action='notify' OR combined;
  ELSE
    IF p_hospital_action IS NOT NULL THEN
      RETURN hr.roster_approval_error(422,'院級動作由院級前一關於核准時決定。');
    END IF;
    last_approval:=NOT EXISTS (SELECT 1 FROM hr.roster_approval_step WHERE case_id=p_case
      AND action IN ('approve','decide') AND status='waiting' AND position>step.position);
  END IF;

  IF last_approval THEN
    IF EXISTS (
      SELECT 1 FROM hr.roster_approval_dependency AS d JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id
      JOIN hr.roster_version AS cv USING(version_id) WHERE d.parent_case_id=p_case AND cv.status<>'effective'
    ) THEN RETURN hr.roster_approval_error(409,'下層班表尚待生效，請完成下層簽核後再處理。'); END IF;
    problem:=hr.roster_approval_version_issue(v.version_id);
    IF problem IS NOT NULL THEN RETURN hr.roster_approval_error(422,problem); END IF;
  END IF;

  UPDATE hr.roster_approval_step SET status='approved' WHERE case_id=p_case AND position=step.position;
  IF needs_choice THEN
    UPDATE hr.roster_approval_step SET action=p_hospital_action,
      status=CASE WHEN combined THEN 'approved' ELSE status END,
      department_ids=CASE WHEN combined THEN department_ids || step.department_ids ELSE department_ids END
    WHERE case_id=p_case AND position=terminal.position;
    IF p_hospital_action='approve' AND terminal.employee_id IS NULL THEN
      UPDATE hr.roster_approval_case SET block_reason='院級簽核人待分派，已列入管理者待處理。' WHERE case_id=p_case;
    END IF;
  END IF;
  INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason)
    VALUES (p_case,CASE WHEN combined THEN terminal.position ELSE step.position END,p_actor,'approve',p_reason);

  IF last_approval THEN
    UPDATE hr.roster_version SET status='superseded' WHERE department_id=v.department_id AND month_start=v.month_start AND status='effective';
    UPDATE hr.roster_version SET status='effective',effective_at=statement_timestamp() WHERE version_id=v.version_id;
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(p_case,p_actor,'effective');
    SELECT * INTO terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='notify';
    IF FOUND THEN
      IF hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
        UPDATE hr.roster_approval_step SET status='notified' WHERE case_id=p_case AND position=terminal.position;
        INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES (p_case,terminal.position,p_actor,'notify');
      ELSE
        UPDATE hr.roster_approval_case SET block_reason='院級知會待處理，班表已生效。' WHERE case_id=p_case;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('caseId',p_case::text,'effective',last_approval);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_review(p_actor integer,p_case bigint,p_action text,p_position integer,p_reason text)
RETURNS jsonb LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT hr.roster_approval_review(p_actor,p_case,p_action,p_position,p_reason,NULL)
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_card(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'caseId',a.case_id::text,'unit',d.name,'month',to_char(v.month_start,'YYYY-MM'),
    'version',v.version_no,'status',v.status,'submittedAt',a.submitted_at,'submittedBy',sender.name,'late',a.is_late,
    'position',step.position,'assignee',reviewer.name,
    'initiatedBy',initiator.name,'initiatorRole',a.initiator_role,
    'needsHospitalAction',coalesce(v.status='submitted' AND a.block_reason IS NULL
      AND step.employee_id=p_actor AND eligibility.active AND hr.roster_approval_needs_hospital_action(p_case,step.position),false),
    'canReview',v.status='submitted' AND a.block_reason IS NULL AND step.employee_id=p_actor AND eligibility.active,
    'canWithdraw',hr.roster_approval_can_withdraw(p_actor,a.case_id),
    'notice',EXISTS(SELECT 1 FROM hr.roster_approval_step AS n WHERE n.case_id=a.case_id
       AND n.employee_id=p_actor AND n.action='notify' AND n.status='notified'),
    'blockReason',coalesce(a.block_reason,CASE
      WHEN v.status='submitted' AND step.position IS NOT NULL AND NOT eligibility.active
        THEN '目前簽核人已無有效指派，已列入管理者待處理。'
      WHEN v.status='submitted' AND EXISTS (
        SELECT 1 FROM hr.roster_approval_dependency AS dep
        JOIN hr.roster_approval_case AS child ON child.case_id=dep.child_case_id
        JOIN hr.roster_version AS cv ON cv.version_id=child.version_id
        WHERE dep.parent_case_id=a.case_id AND cv.status NOT IN ('submitted','effective')
      ) THEN '下層班表需重新送出，請退回本案。'
      WHEN v.status='submitted' AND EXISTS (
        SELECT 1 FROM hr.roster_approval_step AS terminal WHERE terminal.case_id=a.case_id AND terminal.action='decide'
          AND NOT hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role)
      ) THEN '院級承接指派待確認。' END)
  )
  FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
  JOIN hr.department AS d USING(department_id) JOIN hr.employee AS sender ON sender.employee_id=a.submitted_by
  LEFT JOIN hr.employee AS initiator ON initiator.employee_id=a.initiated_by
  LEFT JOIN LATERAL (
    SELECT s.* FROM hr.roster_approval_step AS s
    WHERE s.case_id=a.case_id AND s.status='waiting' AND s.action='approve' ORDER BY s.position LIMIT 1
  ) AS step ON true
  LEFT JOIN hr.employee AS reviewer ON reviewer.employee_id=step.employee_id
  CROSS JOIN LATERAL (SELECT hr.roster_approval_step_active(step.employee_id,step.department_ids,step.hospital_role) AS active) AS eligibility
  WHERE a.case_id=p_case
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_queue(p_actor integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH privileges AS (
    SELECT hr.has_system_admin_grant(p_actor) AS admin,
      EXISTS(SELECT 1 FROM hr.roster_approval_managers() AS m WHERE m.employee_id=p_actor) AS manager
  ), cards AS (
    SELECT hr.roster_approval_card(p_actor,a.case_id) AS body,a.submitted_at
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) CROSS JOIN privileges
    WHERE (v.status='submitted' AND EXISTS (
      SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=a.case_id AND s.employee_id=p_actor
        AND s.action='approve' AND s.status='waiting' AND s.position=(
          SELECT min(current_step.position) FROM hr.roster_approval_step AS current_step
          WHERE current_step.case_id=a.case_id AND current_step.action='approve' AND current_step.status='waiting'
        )
    )) OR (v.status='effective' AND EXISTS (
      SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=a.case_id AND s.employee_id=p_actor
        AND s.action='notify' AND s.status='notified'
    )) OR (privileges.admin AND (v.status='submitted' OR (v.status='effective' AND a.block_reason IS NOT NULL)))
    ORDER BY (v.status='submitted') DESC,a.submitted_at DESC LIMIT 100
  )
  SELECT jsonb_build_object(
    'admin',privileges.admin,'manager',privileges.manager,
    'cards',coalesce((SELECT jsonb_agg(body ORDER BY (body->>'status'='submitted') DESC,submitted_at DESC) FROM cards),'[]'),
    'policies',CASE WHEN privileges.admin THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('unitId',d.department_id,'unit',d.name,
        'hospitalManagerId',p.hospital_manager_id,
        'needsReview',p.department_id IS NOT NULL AND (p.hospital_manager_id IS NULL OR m.manager_id IS NULL))
        ORDER BY d.sort_order,d.department_id)
      FROM hr.department AS d LEFT JOIN hr.approval_policy AS p ON p.department_id=d.department_id AND p.case_type='roster'
      LEFT JOIN hr.approval_active_assignments() AS m ON m.manager_id=p.hospital_manager_id AND m.department_id=1
      WHERE d.is_active AND hr.roster_approval_roster_unit(d.department_id)
    ),'[]') ELSE '[]' END,
    'hospitalManagers',CASE WHEN privileges.admin THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',m.manager_id,'name',e.name,'title',j.name,'role',m.role)
        ORDER BY e.name,m.manager_id)
      FROM hr.approval_active_assignments() AS m JOIN hr.employee AS e USING(employee_id)
      LEFT JOIN hr.job_title AS j USING(job_title_id) WHERE m.department_id=1
    ),'[]') ELSE '[]' END,
    'previewUnits',CASE WHEN privileges.admin THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('unitId',d.department_id,'unit',d.name) ORDER BY d.sort_order,d.department_id)
      FROM hr.department AS d WHERE d.is_active AND (hr.roster_approval_roster_unit(d.department_id)
        OR (d.department_id=1 AND EXISTS(SELECT 1 FROM hr.approval_active_assignments() AS m WHERE m.department_id=1)))
    ),'[]') ELSE '[]' END
  ) FROM privileges
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_detail(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  IF NOT FOUND OR NOT (hr.has_system_admin_grant(p_actor) OR a.submitted_by=p_actor OR EXISTS (
    SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
      AND (s.action='approve' OR s.status='notified')
  )) THEN RETURN hr.roster_approval_error(404,'找不到可查看的班表簽核案件。'); END IF;
  RETURN hr.roster_approval_card(p_actor,p_case) || jsonb_build_object(
    'steps',coalesce((
      SELECT jsonb_agg(jsonb_build_object('position',s.position,'employee',e.name,'action',s.action,'status',s.status,
        'title',j.name,'departmentIds',s.department_ids,
        'roles',(SELECT jsonb_agg(DISTINCT m.role) FROM hr.approval_active_assignments() AS m
          WHERE m.employee_id=s.employee_id AND m.department_id=ANY(s.department_ids)),
        'units',(SELECT jsonb_agg(d.name ORDER BY units.ordinality)
          FROM unnest(s.department_ids) WITH ORDINALITY AS units(id,ordinality)
          JOIN hr.department AS d ON d.department_id=units.id)) ORDER BY s.position)
      FROM hr.roster_approval_step AS s LEFT JOIN hr.employee AS e ON e.employee_id=s.employee_id
      LEFT JOIN hr.job_title AS j USING(job_title_id) WHERE s.case_id=p_case
    ),'[]'),
    'events',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',ev.event_id::text,'actor',e.name,'action',ev.action,
        'at',ev.created_at,'reason',ev.reason) ORDER BY ev.event_id)
      FROM hr.roster_approval_event AS ev JOIN hr.employee AS e ON e.employee_id=ev.actor_id WHERE ev.case_id=p_case
    ),'[]'),
    'days',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',d.roster_day_id::text,'employee',e.name,
        'date',to_char(d.work_date,'YYYY-MM-DD'),'shift',coalesce(t.name,CASE WHEN d.day_kind='work' THEN '自訂工時' ELSE '休息日' END),'note',d.note,
        'times',coalesce((
          SELECT jsonb_agg(jsonb_build_array(
            to_char(s.starts_at AT TIME ZONE 'Asia/Taipei','MM/DD HH24:MI'),
            to_char(s.ends_at AT TIME ZONE 'Asia/Taipei','MM/DD HH24:MI')) ORDER BY s.segment_no)
          FROM hr.roster_shift_segment AS s WHERE s.roster_day_id=d.roster_day_id
        ),'[]')) ORDER BY d.work_date,e.employee_no)
      FROM hr.roster_day AS d JOIN hr.employee AS e USING(employee_id)
      LEFT JOIN hr.roster_shift_type AS t ON t.code=d.shift_code WHERE d.version_id=a.version_id
    ),'[]')
  );
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_request(p_actor integer,p_request jsonb,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  unit_id integer;
  month_start date;
  approval_id bigint;
  hospital_assignment record;
  reason text := nullif(btrim(p_request->>'reason'),'');
BEGIN
  IF p_actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN RETURN hr.roster_approval_error(503,'班表截止日設定有誤。'); END IF;
  IF operation IN ('state','submit','policy','preview','previewActors') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','submit') THEN
    month_start:=(p_request->>'month')||'-01';
    IF month_start IS NULL OR month_start NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' THEN
      RETURN hr.roster_approval_error(400,'請檢查班表月份。');
    END IF;
  END IF;
  IF operation IN ('detail','withdraw','approve','return','reject') THEN approval_id:=(p_request->>'caseId')::bigint; END IF;
  IF operation='state' THEN RETURN hr.roster_approval_state(p_actor,unit_id,month_start,p_due_day); END IF;
  IF operation='queue' THEN RETURN hr.roster_approval_queue(p_actor); END IF;
  IF operation='detail' THEN RETURN hr.roster_approval_detail(p_actor,approval_id); END IF;

  IF operation IN ('preview','previewActors') THEN
    IF NOT hr.has_system_admin_grant(p_actor) OR NOT EXISTS (
      SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active'
    ) THEN RETURN hr.roster_approval_error(403,'目前身分不可預覽簽核流程。'); END IF;
    IF operation='previewActors' THEN
      RETURN jsonb_build_object('actors',coalesce((
        SELECT jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'title',i.title,'role',i.role,
          'departmentId',i.department_id,'department',i.department) ORDER BY i.name,i.id,i.department_id NULLS FIRST)
        FROM hr.approval_preview_actors(unit_id) AS i),'[]'));
    END IF;
    RETURN hr.approval_preview(unit_id,(p_request->>'initiatorId')::integer,(p_request->>'initiatorDepartmentId')::integer);
  END IF;

  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  -- Writers take the matching shared lock so review always sees a consistent draft and dependency set.
  PERFORM pg_advisory_xact_lock(8292,1);
  IF operation='submit' THEN
    RETURN hr.roster_approval_submit(p_actor,unit_id,month_start,(p_request->>'revision')::integer,p_due_day);
  END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,p_request->>'hospitalAction');
  END IF;
  IF operation='policy' AND hr.has_system_admin_grant(p_actor) AND hr.roster_approval_roster_unit(unit_id) THEN
    SELECT m.manager_id,m.role INTO hospital_assignment FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=1 AND m.manager_id=(p_request->>'hospitalManagerId')::integer;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422,'請選擇目前有效的院級承接指派。'); END IF;
    INSERT INTO hr.approval_policy(department_id,case_type,hospital_action,hospital_role,hospital_manager_id,updated_by)
      VALUES (unit_id,'roster',NULL,hospital_assignment.role,hospital_assignment.manager_id,p_actor)
    ON CONFLICT (department_id,case_type) DO UPDATE SET hospital_action=NULL,
      hospital_manager_id=excluded.hospital_manager_id,hospital_role=excluded.hospital_role,
      updated_by=p_actor,updated_at=statement_timestamp();
    RETURN jsonb_build_object('saved',true);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$$;

DO $permissions$
DECLARE
  principal name;
  principals text:='PUBLIC';
  signatures text;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'hr_collector','anon','authenticated','service_role','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot'
  ) LOOP
    principals:=principals || ', ' || quote_ident(principal);
  END LOOP;
  SELECT string_agg(format('hr.%I(%s)',p.proname,pg_get_function_identity_arguments(p.oid)),', ') INTO signatures
  FROM pg_proc AS p WHERE p.pronamespace='hr'::regnamespace AND p.proname IN (
    'approval_active_assignments','approval_hospital_candidate','approval_resolve_route','roster_approval_context',
    'approval_preview_actors','approval_preview','roster_approval_needs_hospital_action','roster_approval_review'
  );
  EXECUTE 'REVOKE ALL ON FUNCTION ' || signatures || ' FROM ' || principals;
END;
$permissions$;

RESET ROLE;
