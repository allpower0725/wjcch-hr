SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

ALTER TABLE hr.roster_approval_case DROP CONSTRAINT roster_approval_case_workflow_mode_check;
ALTER TABLE hr.roster_approval_case ADD CONSTRAINT roster_approval_case_workflow_mode_check
  CHECK (workflow_mode IN ('legacy','aggregate','unit'));

CREATE FUNCTION hr.roster_packet_members(p_unit integer,p_month date,p_direct_only boolean)
RETURNS TABLE(employee_id integer,department_id integer,name text,submission_id bigint,version_id bigint,status text,reason text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.employee_id,e.department_id,e.name::text,
    CASE WHEN m.status='submitted' AND v.version_id IS NOT NULL THEN m.submission_id END,
    v.version_id,
    CASE WHEN v.status='effective' THEN 'effective'
         WHEN m.status='submitted' AND v.version_id IS NOT NULL THEN 'submitted'
         WHEN m.status='returned' THEN 'returned' ELSE 'draft' END,
    (SELECT ev.reason FROM hr.roster_member_submission_event AS ev
      WHERE ev.submission_id=m.submission_id AND ev.action='return' ORDER BY ev.event_id DESC LIMIT 1)
  FROM hr.employee AS e JOIN hr.department AS d USING(department_id)
  LEFT JOIN LATERAL (
    SELECT s.* FROM hr.roster_member_submission AS s
    WHERE s.department_id=e.department_id AND s.month_start=p_month AND s.employee_id=e.employee_id
    ORDER BY (s.status='submitted') DESC,s.submission_id DESC LIMIT 1
  ) AS m ON true
  LEFT JOIN LATERAL (
    SELECT rv.version_id,rv.status FROM hr.roster_version AS rv
    WHERE rv.department_id=e.department_id AND rv.month_start=p_month AND rv.status IN ('draft','submitted','effective')
      AND (m.status IS DISTINCT FROM 'submitted' OR hr.roster_member_snapshot(rv.version_id,e.employee_id)=m.snapshot)
    ORDER BY (rv.status IN ('draft','submitted')) DESC LIMIT 1
  ) AS v ON true
  WHERE d.is_active AND e.employment_status='active' AND CASE WHEN p_direct_only THEN e.department_id=p_unit ELSE hr.roster_packet_owner(e.department_id,0)=p_unit END
$$;

CREATE OR REPLACE FUNCTION hr.roster_packet_members(p_unit integer,p_month date)
RETURNS TABLE(employee_id integer,department_id integer,name text,submission_id bigint,version_id bigint,status text,reason text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT * FROM hr.roster_packet_members(p_unit,p_month,false)
$$;

CREATE FUNCTION hr.roster_unit_can_submit(p_actor integer,p_unit integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(CASE
    WHEN owner.department_id=1 AND p_unit<>1 THEN p_actor=candidate.employee_id
    ELSE hr.roster_packet_can_send(p_actor,owner.department_id)
  END,false)
  FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
  LEFT JOIN LATERAL hr.approval_hospital_candidate(p_unit,'roster',NULL) AS candidate
    ON owner.department_id=1 AND p_unit<>1
$$;

CREATE FUNCTION hr.roster_unit_stage(p_actor integer,p_unit integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received,
      count(*) FILTER (WHERE status='submitted' AND NOT hr.roster_member_is_aggregated(submission_id)) AS available
    FROM members
  ), latest_case AS (
    SELECT a.case_id,v.status FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.department_id=p_unit AND v.month_start=p_month
    ORDER BY (v.status IN ('submitted','effective')) DESC,v.version_no DESC LIMIT 1
  ), route AS (
    SELECT owner.department_id, r.lower_steps,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN latest_case.status IN ('submitted','effective') THEN NULL
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN progress.total=0 THEN '此單位沒有應排人員。'
        WHEN progress.received<progress.total THEN '此單位尚有個人班表未送出或待修正。'
        WHEN progress.available<progress.total THEN '此單位已有個人班表納入其他案件，請核對送出紀錄。'
      END AS reason
    FROM progress CROSS JOIN route LEFT JOIN latest_case ON true
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status IN ('submitted','effective') THEN status
      WHEN reason IS NULL THEN 'ready' WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      ELSE 'draft' END,
    'canSubmit',status IS DISTINCT FROM 'submitted' AND status IS DISTINCT FROM 'effective' AND reason IS NULL,
    'needsHospitalAction',coalesce(needs_choice,false),'reason',reason)
  FROM stage
$$;

CREATE FUNCTION hr.roster_unit_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v bigint;
  new_case bigint;
  owner integer;
  sender_role text;
  route record;
  stage jsonb;
  position integer:=1;
  choice text;
  blocked text;
  combined boolean;
  issue text;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出目前由本人承接的單位班表。');
  END IF;
  stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
  IF NOT (stage->>'canSubmit')::boolean THEN
    RETURN hr.roster_approval_error(409,coalesce(stage->>'reason','此單位班表已送出或生效。'));
  END IF;
  owner:=hr.roster_packet_owner(p_unit,0);
  SELECT m.role INTO sender_role FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=owner AND m.employee_id=p_actor
    ORDER BY (m.role='head') DESC,m.manager_id LIMIT 1;
  SELECT * INTO STRICT route FROM hr.approval_resolve_route(p_unit,p_actor,owner,'roster');
  IF (stage->>'needsHospitalAction')::boolean THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    choice:=p_hospital_action;
  ELSIF p_hospital_action IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,'院級處理方式由院級前一位簽核人決定。');
  ELSE
    choice:=CASE WHEN owner=1 THEN 'approve' ELSE 'decide' END;
  END IF;
  IF owner=1 THEN
    route.hospital_person:=p_actor;
    route.hospital_role:=sender_role;
  ELSIF choice='approve' AND route.hospital_person IS NULL THEN
    blocked:=route.hospital_reason;
  END IF;
  combined:=owner<>1 AND choice='approve' AND route.hospital_person IS NOT DISTINCT FROM p_actor;

  SELECT version_id INTO v FROM hr.roster_version
    WHERE department_id=p_unit AND month_start=p_month AND status='draft' FOR UPDATE;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(409,'此單位的班表草稿已變更。'); END IF;
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked,'unit')
    RETURNING case_id INTO new_case;
  INSERT INTO hr.roster_approval_case_member(case_id,submission_id)
    SELECT new_case,m.submission_id FROM hr.roster_packet_members(p_unit,p_month,true) AS m;
  UPDATE hr.roster_version SET status='submitted' WHERE version_id=v;

  INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(new_case,p_actor,'submit');
  IF owner<>1 AND NOT combined THEN
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
      SELECT new_case,1,p_actor,array_agg(p.department_id ORDER BY p.depth),'approve','approved'
      FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
      WHERE p.department_id<>1 AND m.employee_id=p_actor;
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,1,p_actor,'approve');
    position:=2;
  END IF;
  IF owner<>1 THEN
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
      SELECT new_case,position+s.ordinality-1,(s.step->>'employee_id')::integer,
        ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x),'approve','waiting'
      FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step,ordinality);
    position:=position+jsonb_array_length(route.lower_steps);
  END IF;
  INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,hospital_role,action,status)
    VALUES(new_case,position,route.hospital_person,
      CASE WHEN combined THEN ARRAY[1,owner] ELSE ARRAY[1] END,route.hospital_role,choice,
      CASE WHEN combined THEN 'approved' ELSE 'waiting' END);
  IF combined THEN
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,position,p_actor,'approve');
  END IF;
  issue:=hr.roster_packet_issue(new_case);
  IF issue IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='P7042',MESSAGE=issue; END IF;
  IF choice='notify' OR combined THEN PERFORM hr.roster_packet_finish(p_actor,new_case); END IF;
  RETURN jsonb_build_object('caseId',new_case::text,'effective',choice='notify' OR combined);
EXCEPTION WHEN SQLSTATE 'P7042' THEN
  RETURN hr.roster_approval_error(422,SQLERRM);
END;
$$;

CREATE FUNCTION hr.roster_unit_review(p_actor integer,p_case bigint,p_action text,p_position integer,p_reason text,p_hospital_action text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v hr.roster_version%ROWTYPE;
  sender integer;
  result jsonb;
  issue text;
BEGIN
  SELECT rv.* INTO STRICT v FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS rv USING(version_id) WHERE a.case_id=p_case;
  PERFORM hr.roster_month_workflow_lock(v.month_start);
  IF p_action='withdraw' THEN
    SELECT submitted_by INTO sender FROM hr.roster_approval_case WHERE case_id=p_case;
    IF NOT hr.roster_approval_can_withdraw(p_actor,p_case) OR sender<>p_actor THEN
      RETURN hr.roster_approval_error(409,'案件已有後續簽核或目前身分不可取回。');
    END IF;
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,true);
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(p_case,p_actor,'withdraw');
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action='reject' THEN RETURN hr.roster_approval_error(422,'需要補正時請退回單位班表。'); END IF;
  IF p_action='approve' AND v.status='submitted' AND EXISTS(
    SELECT 1 FROM hr.roster_review_pending(p_actor,v.month_start) AS pending WHERE pending.case_id=p_case
  ) THEN
    issue:=hr.roster_packet_issue(p_case);
    IF issue IS NOT NULL THEN RETURN hr.roster_approval_error(422,issue); END IF;
  END IF;
  result:=hr.roster_approval_review(p_actor,p_case,p_action,p_position,p_reason,p_hospital_action);
  IF p_action='return' AND NOT result?'error' THEN
    WITH returned AS (
      UPDATE hr.roster_member_submission AS m SET status='returned'
      FROM hr.roster_approval_case_member AS link
      WHERE link.case_id=p_case AND link.submission_id=m.submission_id AND m.status='submitted'
      RETURNING m.submission_id
    )
    INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action,reason)
      SELECT submission_id,p_actor,'return',p_reason FROM returned;
  END IF;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_can_withdraw(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE a.case_id=p_case AND a.submitted_by=p_actor AND v.status='submitted'
      AND (a.workflow_mode<>'unit' OR hr.roster_unit_can_submit(p_actor,v.department_id))
    AND NOT EXISTS (SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.status<>'waiting'
      AND NOT (a.workflow_mode='unit' AND s.position=1 AND s.status='approved' AND s.employee_id=p_actor
        AND NOT 1=ANY(s.department_ids)))
      AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_dependency AS dep
        JOIN hr.roster_approval_case AS parent ON parent.case_id=dep.parent_case_id
        JOIN hr.roster_version AS pv ON pv.version_id=parent.version_id
        WHERE dep.child_case_id=p_case AND pv.status IN ('submitted','effective')
      )
  )
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_card(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT hr.roster_approval_card_before_packets(p_actor,p_case) ||
    CASE WHEN a.workflow_mode='aggregate' THEN jsonb_build_object(
      'workflowMode','aggregate','canReturn',hr.roster_packet_can_return(p_actor,p_case),
      'canWithdraw',hr.roster_packet_can_withdraw(p_actor,p_case),'needsHospitalAction',false,
      'canReview',hr.roster_packet_can_return(p_actor,p_case) AND EXISTS(
        SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
          AND s.status='waiting' AND s.action='approve' AND 1=ANY(s.department_ids)
      )) WHEN a.workflow_mode='unit' THEN jsonb_build_object('workflowMode','unit') ELSE '{}' END
  FROM hr.roster_approval_case AS a WHERE a.case_id=p_case
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_units(p_actor integer,p_month date)
RETURNS TABLE(unit_id integer,unit text,label text,stage_id integer,case_id bigint,sort_order integer)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH staffed AS (
    SELECT d.department_id,d.name,d.sort_order,hr.roster_unit_can_submit(p_actor,d.department_id) AS responsible
    FROM hr.department AS d WHERE d.is_active AND EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE e.department_id=d.department_id AND e.employment_status='active'
    )
  ), pending AS (
    SELECT DISTINCT ON (u.unit_id) u.unit_id,p.case_id
    FROM hr.roster_review_pending(p_actor,p_month) AS p
    CROSS JOIN LATERAL hr.roster_review_case_units(p.case_id) AS u
    ORDER BY u.unit_id,p.case_id DESC
  )
  SELECT s.department_id,s.name::text,hr.roster_review_unit_label(s.department_id),
    CASE WHEN s.responsible AND p.case_id IS NULL THEN s.department_id END,p.case_id,s.sort_order::integer
  FROM staffed AS s LEFT JOIN pending AS p ON p.unit_id=s.department_id
  WHERE p.case_id IS NOT NULL OR s.responsible
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_list(p_actor integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH inbox AS (
    SELECT a.case_id,v.status,a.submitted_at FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE v.month_start=p_month AND (hr.roster_review_notice(p_actor,a.case_id) OR EXISTS (
      SELECT 1 FROM hr.roster_review_pending(p_actor,p_month) AS p WHERE p.case_id=a.case_id
    )) ORDER BY (v.status='submitted') DESC,a.submitted_at DESC,a.case_id DESC LIMIT 100
  )
  SELECT jsonb_build_object('canOpen',hr.roster_review_access(p_actor),'units',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',u.unit_id,'name',u.unit,'label',u.label,
      'status',CASE WHEN u.case_id IS NOT NULL THEN 'submitted' ELSE progress.body->>'status' END,
      'received',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'received')::integer END,
      'total',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'total')::integer END)
      ORDER BY u.sort_order,u.unit,u.unit_id)
    FROM hr.roster_review_units(p_actor,p_month) AS u
    LEFT JOIN LATERAL (SELECT hr.roster_unit_stage(p_actor,u.unit_id,p_month) AS body) AS progress ON u.case_id IS NULL
    LEFT JOIN LATERAL (
      SELECT count(DISTINCT m.employee_id)::integer AS total FROM hr.roster_packet_tree(u.case_id,true) AS p
      JOIN hr.roster_approval_case_member AS link USING(case_id) JOIN hr.roster_member_submission AS m USING(submission_id)
      WHERE m.department_id=u.unit_id
    ) AS captured ON u.case_id IS NOT NULL
  ),'[]'),'cards',coalesce((
    SELECT jsonb_agg(hr.roster_approval_card(p_actor,i.case_id)||jsonb_build_object('sourceUnits',coalesce((
      SELECT jsonb_agg(d.name ORDER BY d.sort_order,d.department_id) FROM hr.roster_review_case_units(i.case_id) AS u
      JOIN hr.department AS d ON d.department_id=u.unit_id
    ),'[]')) ORDER BY (i.status='submitted') DESC,i.submitted_at DESC,i.case_id DESC) FROM inbox AS i
  ),'[]'))
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_month(p_actor integer,p_unit integer,p_month date,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  selected record;
  stage jsonb;
  members jsonb;
  days jsonb;
  source_case bigint;
  case_status text;
  legacy_version bigint;
  draft_version bigint;
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN
      stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
      IF stage->>'status' IN ('submitted','effective') THEN source_case:=(stage->>'caseId')::bigint; END IF;
    END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id INTO selected
    FROM hr.department AS d JOIN hr.roster_review_case_units(p_case) AS u ON u.unit_id=d.department_id
    JOIN hr.roster_approval_case AS a ON a.case_id=p_case JOIN hr.roster_version AS v USING(version_id)
    WHERE d.department_id=p_unit AND v.month_start=p_month AND hr.roster_review_case_access(p_actor,p_case);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆案件的單位班表。'); END IF;
    source_case:=p_case;
  END IF;

  IF source_case IS NOT NULL THEN
    SELECT v.status,CASE WHEN a.workflow_mode='legacy' THEN v.version_id END INTO case_status,legacy_version
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=source_case;
  ELSE
    SELECT v.version_id INTO draft_version FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status IN ('draft','submitted','effective')
    ORDER BY (v.status IN ('draft','submitted')) DESC,v.version_no DESC LIMIT 1;
  END IF;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,m.submission_id,m.status AS submission_status,
      CASE WHEN source_case IS NOT NULL THEN
        CASE WHEN f.snapshot IS NOT NULL OR legacy_version IS NOT NULL
          THEN CASE WHEN case_status IN ('effective','superseded') THEN 'effective' ELSE 'submitted' END ELSE 'draft' END
        WHEN m.status='submitted' AND hr.roster_member_is_aggregated(m.submission_id) AND EXISTS (
          SELECT 1 FROM hr.roster_version AS v WHERE v.version_id=draft_version AND v.status='effective'
        ) THEN 'effective'
        WHEN m.status IN ('submitted','returned') THEN m.status ELSE 'draft' END AS status,
      CASE WHEN source_case IS NOT NULL THEN coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id))
        WHEN m.status='submitted' THEN m.snapshot ELSE hr.roster_member_snapshot(draft_version,e.employee_id) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN LATERAL (
      SELECT s.submission_id,s.status,s.snapshot FROM hr.roster_member_submission AS s
      WHERE source_case IS NULL AND s.department_id=p_unit AND s.month_start=p_month AND s.employee_id=e.employee_id
      ORDER BY (s.status='submitted') DESC,s.submission_id DESC LIMIT 1
    ) AS m ON true
    WHERE (e.department_id=p_unit AND e.employment_status='active') OR f.employee_id IS NOT NULL
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.submission_status='submitted' AND NOT hr.roster_member_is_aggregated(r.submission_id)
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'shifts',hr.roster_shift_options(),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN source_case::text END);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_case_access(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT hr.roster_review_notice(p_actor,p_case) OR EXISTS (
    SELECT 1 FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE a.case_id=p_case AND (
      (a.submitted_by=p_actor AND CASE WHEN a.workflow_mode='unit'
        THEN hr.roster_unit_can_submit(p_actor,v.department_id) ELSE hr.roster_packet_can_send(p_actor,v.department_id) END)
      OR EXISTS(SELECT 1 FROM hr.roster_review_pending(p_actor,v.month_start) AS p WHERE p.case_id=a.case_id)
      OR EXISTS(SELECT 1 FROM hr.roster_approval_step AS s
        WHERE s.case_id=a.case_id AND s.employee_id=p_actor AND s.action='approve' AND s.status='approved'
          AND hr.roster_approval_step_active(s.employee_id,s.department_ids,s.hospital_role))
    )
  )
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_request(p_actor integer,p_request jsonb,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text:=p_request->>'action';
  unit_id integer;
  month_start date;
  approval_id bigint;
  submission_id bigint;
  reason text:=nullif(btrim(p_request->>'reason'),'');
  hospital_action text:=p_request->>'hospitalAction';
BEGIN
  IF p_actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN RETURN hr.roster_approval_error(503,'班表截止日設定有誤。'); END IF;
  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  IF operation='reviewAccess' THEN RETURN jsonb_build_object('canOpen',hr.roster_review_access(p_actor)); END IF;
  IF operation='reviewCase' THEN RETURN hr.roster_review_case(p_actor,(p_request->>'caseId')::bigint); END IF;
  IF operation IN ('state','memberSubmit','aggregate','preview','previewActors','reviewMonth') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','memberSubmit','aggregate','queue','reviewUnits','reviewMonth') THEN
    IF operation='queue' AND p_request->>'month' IS NULL THEN
      month_start:=date_trunc('month',statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
    ELSE
      IF coalesce(p_request->>'month','') !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
        RETURN hr.roster_approval_error(400,'請檢查班表月份。');
      END IF;
      month_start:=((p_request->>'month')||'-01')::date;
    END IF;
    IF month_start NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' THEN
      RETURN hr.roster_approval_error(400,'請檢查班表月份。');
    END IF;
  END IF;
  IF operation IN ('detail','withdraw','approve','return','reject') THEN approval_id:=(p_request->>'caseId')::bigint; END IF;
  IF operation IN ('memberWithdraw','returnMember') THEN submission_id:=(p_request->>'submissionId')::bigint; END IF;
  IF operation='reviewUnits' THEN RETURN hr.roster_review_list(p_actor,month_start); END IF;
  IF operation='reviewMonth' THEN
    RETURN hr.roster_review_month(p_actor,unit_id,month_start,(p_request->>'caseId')::bigint);
  END IF;
  IF operation='state' THEN RETURN hr.roster_packet_state(p_actor,unit_id,month_start,p_due_day); END IF;
  IF operation='queue' THEN RETURN hr.roster_packet_queue(p_actor,month_start); END IF;
  IF operation='detail' THEN RETURN hr.roster_approval_detail(p_actor,approval_id); END IF;
  IF operation IN ('preview','previewActors') THEN
    IF NOT hr.has_system_admin_grant(p_actor) THEN RETURN hr.roster_approval_error(403,'目前身分不可預覽簽核流程。'); END IF;
    IF operation='previewActors' THEN
      RETURN jsonb_build_object('actors',coalesce((
        SELECT jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'title',i.title,'role',i.role,
          'departmentId',i.department_id,'department',i.department) ORDER BY i.name,i.id,i.department_id NULLS FIRST)
        FROM hr.approval_preview_actors(unit_id) AS i),'[]'));
    END IF;
    RETURN hr.approval_preview(unit_id,(p_request->>'initiatorId')::integer,(p_request->>'initiatorDepartmentId')::integer);
  END IF;
  IF operation='submit' THEN RETURN hr.roster_approval_error(409,'請先送出個人班表，再逐層彙整。'); END IF;
  IF operation='policy' THEN RETURN hr.roster_approval_error(409,'院級承接人由有效指派判定，處理方式由前一層決定。'); END IF;

  PERFORM pg_advisory_xact_lock(8292,1);
  IF operation='memberSubmit' THEN
    RETURN hr.roster_member_submit(p_actor,unit_id,(p_request->>'employeeId')::integer,month_start,
      (p_request->>'revision')::integer,p_due_day);
  END IF;
  IF operation='memberWithdraw' THEN RETURN hr.roster_member_withdraw(p_actor,submission_id); END IF;
  IF operation='aggregate' THEN
    IF p_request->>'scope' IS DISTINCT FROM 'unit' THEN
      RETURN hr.roster_approval_error(409,'班表已改為逐單位簽核，請重新整理。');
    END IF;
    RETURN hr.roster_unit_submit(p_actor,unit_id,month_start,p_due_day,hospital_action);
  END IF;
  IF operation='returnMember' THEN RETURN hr.roster_packet_return_member(p_actor,submission_id,reason); END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='aggregate') THEN
      RETURN hr.roster_packet_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='unit') THEN
      RETURN hr.roster_unit_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_packet_return_member(p_actor integer,p_submission bigint,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  m hr.roster_member_submission%ROWTYPE;
BEGIN
  SELECT * INTO m FROM hr.roster_member_submission WHERE submission_id=p_submission;
  IF NOT FOUND OR NOT hr.roster_unit_can_submit(p_actor,m.department_id) THEN
    RETURN hr.roster_approval_error(404,'找不到可退回的個人班表。');
  END IF;
  PERFORM hr.roster_month_workflow_lock(m.month_start);
  SELECT * INTO STRICT m FROM hr.roster_member_submission WHERE submission_id=p_submission FOR UPDATE;
  IF m.status<>'submitted' OR hr.roster_member_is_aggregated(p_submission) THEN
    RETURN hr.roster_approval_error(409,'個人班表已異動或已納入彙整。');
  END IF;
  IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
    RETURN hr.roster_approval_error(422,'請填寫退回原因，最多 500 字。');
  END IF;
  UPDATE hr.roster_member_submission SET status='returned' WHERE submission_id=p_submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action,reason)
    VALUES(p_submission,p_actor,'return',p_reason);
  RETURN jsonb_build_object('submissionId',p_submission::text);
END;
$$;

DO $permissions$
DECLARE
  principal name;
  principals text:='PUBLIC';
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'hr_collector','anon','authenticated','service_role','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot'
  ) LOOP
    principals:=principals||', '||quote_ident(principal);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION hr.roster_packet_members(integer,date,boolean), '
    || 'hr.roster_unit_can_submit(integer,integer), hr.roster_unit_stage(integer,integer,date), '
    || 'hr.roster_unit_submit(integer,integer,date,integer,text), '
    || 'hr.roster_unit_review(integer,bigint,text,integer,text,text) FROM ' || principals;
END;
$permissions$;

RESET ROLE;
