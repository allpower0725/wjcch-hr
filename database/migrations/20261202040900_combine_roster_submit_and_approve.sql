SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer,p_unit integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received FROM members
  ), batch AS (
    SELECT count(*) AS available,md5(string_agg(submission_id::text,',' ORDER BY submission_id)) AS batch_key
    FROM hr.roster_unit_batch(p_unit,p_month)
  ), latest_case AS (
    SELECT a.case_id,v.status FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.department_id=p_unit AND v.month_start=p_month
    ORDER BY (v.status='submitted') DESC,v.version_no DESC LIMIT 1
  ), route AS (
    SELECT owner.department_id, r.lower_steps, r.hospital_person,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,batch.*,route.hospital_person,
      route.department_id=1 AND jsonb_array_length(route.lower_steps)=0 AS hospital_sender,
      route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN latest_case.status='submitted' THEN '目前有一批簽核中，結案後可再送出。'
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN batch.available=0 AND NOT EXISTS(SELECT 1 FROM hr.roster_version
          WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN '目前沒有可送出的個人班表。'
      END AS reason
    FROM progress CROSS JOIN batch CROSS JOIN route LEFT JOIN latest_case ON true
  ), result AS (
    SELECT *,available>0 AND reason IS NULL AS can_submit
    FROM stage
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status='submitted' THEN status WHEN can_submit THEN 'ready'
      WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      WHEN EXISTS(SELECT 1 FROM hr.roster_version
        WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN 'effective'
      ELSE 'draft' END,
    'canSubmit',can_submit,'batchSize',available,'batchKey',CASE WHEN can_submit THEN batch_key END,
    'canApproveOnSubmit',can_submit AND coalesce(hospital_sender,false),
    'needsHospitalAction',coalesce(needs_choice,false),'reason',reason,
    'hospitalRecipient',CASE WHEN can_submit AND needs_choice THEN (
      SELECT jsonb_build_object('employee',e.name,'title',j.name)
      FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employee_id=hospital_person
    ) END)
  FROM result
$$;

CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text,p_batch_key text,
  p_approve_on_submit boolean,p_approval_reason text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v bigint;
  remaining_version bigint;
  batch_employees integer[];
  batch_submissions bigint[];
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
  approval jsonb;
  failure_status text;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出目前由本人承接的單位班表。');
  END IF;
  stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
  IF NOT (stage->>'canSubmit')::boolean THEN
    RETURN hr.roster_approval_error(409,coalesce(stage->>'reason','目前沒有可送出的個人班表。'));
  END IF;
  IF p_batch_key IS NOT NULL AND p_batch_key IS DISTINCT FROM stage->>'batchKey' THEN
    RETURN hr.roster_approval_error(409,'這批可送出的班表已變更，請重新載入後確認。');
  END IF;
  IF p_approve_on_submit AND (
      NOT coalesce((stage->>'canApproveOnSubmit')::boolean,false)
      OR p_batch_key IS NULL OR p_hospital_action IS NOT NULL
    ) THEN
    RETURN hr.roster_approval_error(409,'目前的簽核人或送出條件已變更，請重新載入後確認。');
  END IF;
  IF p_approve_on_submit AND char_length(p_approval_reason)>500 THEN
    RETURN hr.roster_approval_error(422,'簽核意見最多 500 字。');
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
  SELECT array_agg(employee_id),array_agg(submission_id)
    INTO batch_employees,batch_submissions FROM hr.roster_unit_batch(p_unit,p_month);
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked,'unit')
    RETURNING case_id INTO new_case;
  INSERT INTO hr.roster_approval_case_member(case_id,submission_id)
    SELECT new_case,unnest(batch_submissions);
  UPDATE hr.roster_version SET status='submitted' WHERE version_id=v;
  IF EXISTS(SELECT 1 FROM hr.roster_day WHERE version_id=v AND NOT employee_id=ANY(batch_employees)) THEN
    INSERT INTO hr.roster_version(department_id,month_start,version_no,revision,updated_by_employee_id)
      SELECT p_unit,p_month,max(version_no)+1,(SELECT revision+1 FROM hr.roster_version WHERE version_id=v),p_actor
      FROM hr.roster_version WHERE department_id=p_unit AND month_start=p_month
      RETURNING version_id INTO remaining_version;
    UPDATE hr.roster_day SET version_id=remaining_version WHERE version_id=v AND NOT employee_id=ANY(batch_employees);
  END IF;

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
  IF p_approve_on_submit THEN
    approval:=hr.roster_unit_review(p_actor,new_case,'approve',position,p_approval_reason,NULL);
    IF NOT coalesce((approval->>'effective')::boolean,false) THEN
      RAISE EXCEPTION USING ERRCODE='P7043',MESSAGE=coalesce(approval->>'error','此批班表尚無法完成簽核。'),
        DETAIL=coalesce(approval->>'status','409');
    END IF;
    RETURN approval;
  END IF;
  IF choice='notify' OR combined THEN PERFORM hr.roster_packet_finish(p_actor,new_case); END IF;
  RETURN jsonb_build_object('caseId',new_case::text,'effective',choice='notify' OR combined);
EXCEPTION WHEN SQLSTATE 'P7042' THEN
  RETURN hr.roster_approval_error(422,SQLERRM);
WHEN SQLSTATE 'P7043' THEN
  GET STACKED DIAGNOSTICS failure_status=PG_EXCEPTION_DETAIL;
  RETURN hr.roster_approval_error(failure_status::integer,SQLERRM);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text,p_batch_key text)
RETURNS jsonb LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT hr.roster_unit_submit(p_actor,p_unit,p_month,p_due_day,p_hospital_action,p_batch_key,false,NULL)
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
    RETURN hr.roster_unit_submit(p_actor,unit_id,month_start,p_due_day,hospital_action,p_request->>'batchKey',
      p_request->'approveOnSubmit'='true'::jsonb,reason);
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

CREATE OR REPLACE FUNCTION hr.roster_review_case(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  detail jsonb;
BEGIN
  IF NOT hr.roster_review_case_access(p_actor,p_case) THEN
    RETURN hr.roster_approval_error(404,'找不到可查看的班表簽核案件。');
  END IF;
  detail:=hr.roster_approval_detail(p_actor,p_case)-'days';
  IF detail?'error' THEN RETURN detail; END IF;
  RETURN detail||jsonb_build_object('units',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',d.department_id,'name',d.name,'label',hr.roster_review_unit_label(d.department_id))
      ORDER BY d.sort_order,d.department_id)
    FROM hr.roster_review_case_units(p_case) AS u JOIN hr.department AS d ON d.department_id=u.unit_id
  ),'[]'),'events',coalesce((
    SELECT jsonb_agg(raw.event || jsonb_build_object('actorId',original.actor_id) ||
      CASE WHEN e.employee_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
        'operatorId',e.employee_id,'operatedBy',e.name,'operatorNo',e.employee_no) END ORDER BY raw.ordinality)
    FROM jsonb_array_elements(detail->'events') WITH ORDINALITY AS raw(event,ordinality)
    JOIN hr.roster_approval_event AS original ON original.event_id=(raw.event->>'id')::bigint AND original.case_id=p_case
    LEFT JOIN hr.admin_identity_switch_action AS operation ON operation.action_id=original.identity_switch_action_id
    LEFT JOIN hr.admin_identity_switch AS s USING(switch_id)
    LEFT JOIN hr.employee AS e ON e.employee_id=s.operator_employee_id
  ),'[]'));
END;
$$;

REVOKE ALL ON FUNCTION hr.roster_unit_submit(integer,integer,date,integer,text,text,boolean,text) FROM PUBLIC;

RESET ROLE;
