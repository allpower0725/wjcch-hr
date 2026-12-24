-- Takes 20261227090000_add_unit_roster_sheet back. Put the website back first, and export hr.roster_unit_plan and
-- hr.roster_unit_order before running this if their rows are wanted.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.roster_approval_request(p_actor integer, p_request jsonb, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  IF operation='reviewAccess' THEN RETURN jsonb_build_object('canOpen',hr.roster_review_access(p_actor)); END IF;
  IF operation='reviewCase' THEN RETURN hr.roster_review_case(p_actor,(p_request->>'caseId')::bigint); END IF;
  IF operation='reviewInbox' THEN RETURN hr.roster_review_inbox(p_actor); END IF;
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
$function$
;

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
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline','overtimeSubmit','overtimeWithdraw');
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
  IF operation='unitAttendance' THEN
    RETURN hr.unit_attendance(current_switch.target_employee_id,p_request);
  END IF;
  IF operation IN ('corrections','correctionRoute','correctionCase') THEN
    RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase','swapPeople','swapDates','swapQuote') THEN
    RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('overtimes','overtimeQuote','overtimeRoute','overtimeCase') THEN
    RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('approvalInbox','approvalCase') THEN
    RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation='homeAttention' THEN
    RETURN hr.home_attention_counts(current_switch.target_employee_id,NULL,p_due_day);
  END IF;
  IF operation='homeAttentionItems' THEN
    IF coalesce(p_request->>'card','') NOT IN ('corrections','leave','overtime','roster') THEN
      RETURN hr.roster_approval_error(400,'找不到這項功能的待處理事項。');
    END IF;
    RETURN jsonb_build_object('items',coalesce(hr.home_attention_items(current_switch.target_employee_id,NULL,
      p_due_day,p_request->>'card')->(p_request->>'card'),'[]'::jsonb));
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase','reviewInbox') THEN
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
    IF operation IN ('overtimeSubmit','overtimeWithdraw') THEN
      RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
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
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_switch_write(p_switch hr.admin_identity_switch, p_request jsonb, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text:=p_request->>'action';
  unit integer:=(p_request->>'unitId')::integer;
  period date;
  employee integer:=(p_request->>'employeeId')::integer;
  approval_case bigint:=(p_request->>'caseId')::bigint;
  submission bigint:=(p_request->>'submissionId')::bigint;
  version bigint;
  dates date[];
  result jsonb;
  last_case_event bigint;
  last_member_event bigint;
  audit bigint;
BEGIN
  IF p_request ? 'month' THEN
    IF (p_request->>'month') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
  END IF;
  IF operation='saveDraft' THEN
    dates:=ARRAY(SELECT v::date FROM jsonb_array_elements_text(p_request->'dates') AS v);
    result:=hr.roster_draft_save(p_switch.target_employee_id,unit,employee,period,(p_request->>'revision')::integer,
      dates,p_request->>'kind',ARRAY(SELECT v::integer FROM jsonb_array_elements_text(p_request->'starts') AS v),
      ARRAY(SELECT v::integer FROM jsonb_array_elements_text(p_request->'ends') AS v),
      p_request->>'code',p_request->>'note',coalesce((p_request->>'legacy')::boolean,false));
    IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='P7140',MESSAGE=result::text; END IF;
    IF p_request->>'kind' IS NULL THEN operation:='deleteDraft'; END IF;
    SELECT v.version_id INTO STRICT version FROM hr.roster_version AS v
    WHERE v.department_id=unit AND v.month_start=period AND v.status='draft';
  ELSE
    -- The approval dispatcher uses this same lock for every write, so event IDs added below belong to this operation.
    PERFORM pg_advisory_xact_lock(8292,1);
    SELECT coalesce(max(event_id),0) INTO last_case_event FROM hr.roster_approval_event;
    SELECT coalesce(max(event_id),0) INTO last_member_event FROM hr.roster_member_submission_event;
    result:=hr.roster_approval_request(p_switch.target_employee_id,p_request,p_due_day);
    IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='P7140',MESSAGE=result::text; END IF;
    approval_case:=coalesce((result->>'caseId')::bigint,approval_case);
    submission:=coalesce((result->>'submissionId')::bigint,submission);
    IF approval_case IS NOT NULL THEN
      SELECT v.department_id,v.month_start,v.version_id INTO STRICT unit,period,version
      FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=approval_case;
    ELSIF submission IS NOT NULL THEN
      SELECT m.department_id,m.month_start,m.version_id,m.employee_id INTO STRICT unit,period,version,employee
      FROM hr.roster_member_submission AS m WHERE m.submission_id=submission;
    END IF;
  END IF;

  INSERT INTO hr.admin_identity_switch_action(switch_id,action,department_id,month_start,employee_id,affected_dates,
    roster_version_id,member_submission_id,case_id)
  VALUES(p_switch.switch_id,operation,unit,period,employee,dates,version,submission,approval_case)
  RETURNING action_id INTO audit;

  UPDATE hr.roster_approval_event SET identity_switch_action_id=audit WHERE event_id>last_case_event
    AND actor_id=p_switch.target_employee_id AND created_at=statement_timestamp() AND identity_switch_action_id IS NULL;
  UPDATE hr.roster_member_submission_event SET identity_switch_action_id=audit WHERE event_id>last_member_event
    AND actor_id=p_switch.target_employee_id AND created_at=statement_timestamp() AND identity_switch_action_id IS NULL;
  RETURN result;
EXCEPTION WHEN SQLSTATE 'P7140' THEN
  RETURN SQLERRM::jsonb;
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer, p_unit integer, p_month date, p_due_day integer, p_hospital_action text, p_batch_key text, p_approve_on_submit boolean, p_approval_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,blocked,'unit')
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) FILTER (WHERE status<>'leave') AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received FROM members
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_approval_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
    IF a.workflow_mode='unit' THEN PERFORM hr.roster_unit_carry_effective(v.version_id); END IF;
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_packet_return_member(p_actor integer, p_submission bigint, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_member_is_aggregated(p_submission bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_case_member AS m
    JOIN hr.roster_approval_case AS c USING(case_id)
    JOIN hr.roster_version AS v USING(version_id)
    WHERE m.submission_id=p_submission AND v.status IN ('submitted','effective','superseded')
  )
$function$
;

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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_view(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH member AS (
    SELECT 1 FROM hr.employee AS e JOIN hr.department AS d USING (department_id)
    WHERE e.employee_id=p_actor AND e.department_id=p_unit AND e.employment_status='active' AND d.is_active
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), people AS (
    SELECT e.employee_id, e.employee_no, e.name, t.name AS job_title
    FROM member CROSS JOIN hr.employee AS e LEFT JOIN hr.job_title AS t USING (job_title_id)
    WHERE e.department_id=p_unit AND e.employment_status='active'
  )
  SELECT jsonb_build_object(
    'people', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'name', p.name,
      'jobTitle', p.job_title) ORDER BY p.employee_no) FROM people AS p), '[]'::jsonb),
    -- A colleague's day off reads 休假 whatever it is, so no one can tell who planned 特休假.
    'days', coalesce((SELECT jsonb_agg(CASE WHEN day->>'kind'='off' AND (day->>'employeeId')::integer<>p_actor
        THEN day - 'note' - 'shiftId' || '{"code":"OFF","name":"休假"}'::jsonb ELSE day - 'note' END ORDER BY day->>'date', (day->>'employeeId')::integer)
      FROM hr.roster_workspace_draft(p_unit, p_month,
        (SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id)) FROM people AS p)) AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.days) AS day), '[]'::jsonb),
    -- Colleagues see that someone is on 長假, not the 假別.
    'longLeaves', hr.long_leaves(ARRAY(SELECT p.employee_id FROM people AS p), p_month-7,
      (p_month+interval '1 month')::date+6, false))
  FROM member
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_review_month(p_actor integer, p_unit integer, p_month date, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  selected record;
  stage jsonb;
  members jsonb;
  days jsonb;
  source_case bigint;
  case_status text;
  legacy_version bigint;
  unit_case boolean:=false;
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN stage:=hr.roster_unit_stage(p_actor,p_unit,p_month); END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id,NULL::bigint AS case_id INTO selected
    FROM hr.department AS d JOIN hr.roster_review_case_units(p_case) AS u ON u.unit_id=d.department_id
    JOIN hr.roster_approval_case AS a ON a.case_id=p_case JOIN hr.roster_version AS v USING(version_id)
    WHERE d.department_id=p_unit AND v.month_start=p_month AND hr.roster_review_case_access(p_actor,p_case);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆案件的單位班表。'); END IF;
    source_case:=p_case;
  END IF;

  IF source_case IS NOT NULL THEN
    SELECT v.status,CASE WHEN a.workflow_mode='legacy' THEN v.version_id END,a.workflow_mode='unit'
    INTO case_status,legacy_version,unit_case
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=source_case;
  END IF;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,m.submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(m.version_id,e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(r.submission_id)
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_approval_card(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT hr.roster_approval_card_before_packets(p_actor,p_case) ||
    CASE WHEN a.workflow_mode='aggregate' THEN jsonb_build_object(
      'workflowMode','aggregate','canReturn',hr.roster_packet_can_return(p_actor,p_case),
      'canWithdraw',hr.roster_packet_can_withdraw(p_actor,p_case),'needsHospitalAction',false,
      'canReview',hr.roster_packet_can_return(p_actor,p_case) AND EXISTS(
        SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
          AND s.status='waiting' AND s.action='approve' AND 1=ANY(s.department_ids)
      )) WHEN a.workflow_mode='unit' THEN jsonb_build_object('workflowMode','unit') ELSE '{}' END
  FROM hr.roster_approval_case AS a WHERE a.case_id=p_case
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_planned_leave(p_employee integer, p_code text, p_at timestamp with time zone)
 RETURNS TABLE(charged bigint, charged_before bigint, kept bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH base AS (
    SELECT e.employee_id, p_at AS set_at, (now() AT TIME ZONE 'Asia/Taipei')::date AS today, e.department_id, k.shift_type_id
    FROM hr.employee AS e
    LEFT JOIN hr.roster_shift_type AS k ON k.department_id IS NULL AND k.kind = 'off' AND k.code = p_code
    WHERE e.employee_id = p_employee
  ), planned AS (
    -- Every day of the person's rosters planned as this leave, whatever became of the version it is in.
    SELECT b.set_at, b.today, b.department_id AS unit_id, d.employee_id, d.work_date, v.version_id, v.department_id,
      v.month_start, v.status, v.effective_at
    FROM base AS b
    JOIN hr.roster_day AS d ON d.employee_id = b.employee_id AND d.shift_type_id = b.shift_type_id
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
  ), charged AS (
    -- In force now, on the version that decides the day, and not within an approved 長假.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE p.status = 'effective' AND NOT EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p.employee_id AND d.work_date = p.work_date AND v.status = 'effective'
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = p.employee_id AND l.by_day AND a.status = 'approved'
        AND NOT isempty(hr.leave_taken(l, p.work_date))
    )
  ), charged_before AS (
    -- The same at p_at.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE p.effective_at <= p.set_at AND NOT EXISTS (
      SELECT 1 FROM hr.roster_version AS v
      WHERE v.department_id = p.department_id AND v.month_start = p.month_start AND v.effective_at <= p.set_at
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p.employee_id AND d.work_date = p.work_date AND v.effective_at <= p.set_at
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      -- 長假 as it was then: an end or a cancellation approved since had not shortened it yet.
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      LEFT JOIN LATERAL (
        SELECT x.before_ends_at FROM hr.leave_cancellation AS x JOIN hr.approval_case AS c ON c.case_id = x.case_id
        WHERE x.leave_case_id = l.case_id AND c.status = 'approved' AND c.closed_at > p.set_at
        ORDER BY x.case_id LIMIT 1
      ) AS cut ON true
      WHERE l.employee_id = p.employee_id AND l.by_day AND a.closed_at <= p.set_at
        AND (a.status = 'approved' OR (a.status = 'cancelled' AND cut.before_ends_at IS NOT NULL))
        AND p.work_date >= (l.starts_at AT TIME ZONE 'Asia/Taipei')::date
        AND p.work_date < (coalesce(cut.before_ends_at, l.ends_at) AT TIME ZONE 'Asia/Taipei')::date
    )
  ), kept AS (
    -- Set aside until the roster is in force: what is sent, and drafts from this month on in the person's own unit. A
    -- past month never sent holds nothing.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE (p.status = 'submitted' OR (p.status = 'draft' AND (
        (p.department_id = p.unit_id AND p.month_start >= date_trunc('month', p.today)::date)
        OR EXISTS (SELECT 1 FROM hr.roster_member_submission AS s
          WHERE s.version_id = p.version_id AND s.employee_id = p.employee_id AND s.status = 'submitted'))))
      AND NOT EXISTS (
        SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
        WHERE v.department_id = p.department_id AND v.month_start = p.month_start AND v.status = 'effective'
          AND d.employee_id = p.employee_id)
      AND NOT EXISTS (SELECT 1 FROM charged AS c WHERE c.work_date = p.work_date)
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p.employee_id AND l.by_day AND a.status = 'approved'
          AND NOT isempty(hr.leave_taken(l, p.work_date)))
  )
  SELECT (SELECT count(*) FROM charged), (SELECT count(*) FROM charged_before), (SELECT count(*) FROM kept)
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_swap_changes(p_days jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 特休假 and 補休假 are the person's own and do not go to the colleague, whose day becomes 一般休假.
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', CASE WHEN theirs.day->>'kind' = 'off' AND theirs.day->>'code' IN ('AL', 'CL')
        THEN theirs.day || (SELECT jsonb_build_object('code', t.code, 'name', t.name, 'shiftTypeId', t.shift_type_id)
          FROM hr.roster_shift_type AS t WHERE t.department_id IS NULL AND t.kind = 'off' AND t.code = 'R')
        ELSE theirs.day END) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$function$
;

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
      AND a.status NOT IN ('withdrawn', 'cancelled')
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
      (SELECT e.event_id::text, CASE e.action WHEN 'submit' THEN 'sent' ELSE 'effective' END, e.actor_id, e.created_at, NULL
        FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a ON a.case_id = link.case_id
        JOIN hr.roster_version AS v ON v.version_id = a.version_id
        JOIN hr.roster_approval_event AS e ON e.case_id = a.case_id
        WHERE m.status = 'submitted' AND link.submission_id = m.submission_id AND e.action IN ('submit', 'effective')
          AND v.status IN ('submitted', 'effective', 'superseded') AND a.submitted_by <> m.employee_id
        ORDER BY e.event_id DESC LIMIT 1)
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
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_initialize_roster(p_login bytea, p_expected jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET lock_timeout TO '3s'
AS $function$
DECLARE
  operator_id integer;
  row_counts jsonb;
  -- The emails that stay.
  kept_notifications bigint[];
  kept_messages bigint[];
  kept_runs bigint[];
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;

  IF p_expected IS NOT NULL THEN
    -- The same transaction locks coordinate roster editing, submission and approval, and the claiming of emails.
    PERFORM pg_advisory_xact_lock(8292, 1);
    PERFORM pg_advisory_xact_lock(8294, 0);
    LOCK TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
      hr.roster_member_submission, hr.roster_member_submission_event,
      hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
      hr.roster_approval_event, hr.roster_approval_dependency,
      hr.approval_case, hr.approval_case_step, hr.approval_case_event,
      hr.punch_correction, hr.punch_correction_break,
      hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
      hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening, hr.comp_leave_opening,
      hr.email_run, hr.email_message, hr.email_notification IN ACCESS EXCLUSIVE MODE;

    IF NOT EXISTS (SELECT 1 FROM hr.line_login_identity(p_login) AS i WHERE i.employee_id = operator_id)
      OR NOT hr.has_system_admin_grant(operator_id) THEN
      RETURN jsonb_build_object('status', 403, 'error', '登入身分或授權已變更，請重新登入。');
    END IF;
    -- After half an hour a message without a result counts as failed, as in hr.email_dispatch_begin.
    IF EXISTS (SELECT 1 FROM hr.email_message AS m
      WHERE m.status = 'sending' AND m.created_at >= statement_timestamp() - interval '30 minutes') THEN
      RETURN jsonb_build_object('status', 409, 'error', '通知信寄送中，請稍後再試。');
    END IF;
  END IF;

  SELECT coalesce(array_agg(n.notification_id), '{}'),
    coalesce(array_agg(DISTINCT n.message_id) FILTER (WHERE n.message_id IS NOT NULL), '{}')
  INTO kept_notifications, kept_messages
  FROM hr.email_notification AS n JOIN hr.approval_case AS a ON a.case_id = n.case_id
  WHERE a.case_type = 'profile_change' AND CASE n.kind WHEN 'profile_change' THEN a.status = 'submitted'
    -- News of a 個人資料 request recent enough to be sent again.
    WHEN 'progress' THEN n.item->'details'->>'of' = 'profile_change'
      AND (n.item->'details'->>'at')::timestamptz > statement_timestamp() - interval '3 days'
    ELSE false END;
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO kept_runs
  FROM hr.email_message AS m WHERE m.message_id = ANY(kept_messages);

  SELECT jsonb_build_object(
    'roster_version', (SELECT count(*) FROM hr.roster_version),
    'roster_day', (SELECT count(*) FROM hr.roster_day),
    'roster_shift_segment', (SELECT count(*) FROM hr.roster_shift_segment),
    'roster_member_submission', (SELECT count(*) FROM hr.roster_member_submission),
    'roster_member_submission_event', (SELECT count(*) FROM hr.roster_member_submission_event),
    'roster_approval_case', (SELECT count(*) FROM hr.roster_approval_case),
    'roster_approval_case_member', (SELECT count(*) FROM hr.roster_approval_case_member),
    'roster_approval_step', (SELECT count(*) FROM hr.roster_approval_step),
    'roster_approval_event', (SELECT count(*) FROM hr.roster_approval_event),
    'roster_approval_dependency', (SELECT count(*) FROM hr.roster_approval_dependency),
    'punch_correction', (SELECT count(*) FROM hr.punch_correction),
    'punch_correction_break', (SELECT count(*) FROM hr.punch_correction_break),
    'leave_request', (SELECT count(*) FROM hr.leave_request),
    'leave_substitute', (SELECT count(*) FROM hr.leave_substitute),
    'leave_cancellation', (SELECT count(*) FROM hr.leave_cancellation),
    'shift_swap', (SELECT count(*) FROM hr.shift_swap),
    'overtime_request', (SELECT count(*) FROM hr.overtime_request),
    'overtime_correction', (SELECT count(*) FROM hr.overtime_correction),
    'approval_case', (SELECT count(*) FROM hr.approval_case AS a WHERE a.case_type <> 'profile_change'),
    'approval_case_step', (SELECT count(*) FROM hr.approval_case_step AS s
      JOIN hr.approval_case AS a ON a.case_id = s.case_id WHERE a.case_type <> 'profile_change'),
    'approval_case_event', (SELECT count(*) FROM hr.approval_case_event AS e
      JOIN hr.approval_case AS a ON a.case_id = e.case_id WHERE a.case_type <> 'profile_change'),
    'annual_leave_opening', (SELECT count(*) FROM hr.annual_leave_opening),
    'comp_leave_opening', (SELECT count(*) FROM hr.comp_leave_opening),
    'email_run', (SELECT count(*) FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs)),
    'email_message', (SELECT count(*) FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages)),
    'email_notification', (SELECT count(*) FROM hr.email_notification AS n
      WHERE n.notification_id <> ALL(kept_notifications))
  ) INTO row_counts;

  IF p_expected IS NULL THEN
    RETURN jsonb_build_object('counts', row_counts);
  ELSIF p_expected IS DISTINCT FROM row_counts THEN
    RETURN jsonb_build_object('status', 409, 'error', '資料筆數已變更，請核對後重新確認。', 'counts', row_counts);
  END IF;

  PERFORM set_config('hr.employee_actor', operator_id::text, true);
  PERFORM hr.employee_change_add(o.employee_id, 'updated', jsonb_build_array(jsonb_build_object(
    'field', 'annualLeaveOpening', 'before', trim_scale(round(o.minutes / 60.0, 1))::text || ' 小時', 'after', NULL,
    'note', '資料初始化')))
  FROM hr.annual_leave_opening AS o;
  PERFORM hr.employee_change_add(o.employee_id, 'updated', jsonb_build_array(jsonb_build_object(
    'field', 'compLeaveOpening', 'before',
    coalesce(nullif(concat_ws(' ', nullif(o.minutes / 60, 0) || ' 小時', nullif(o.minutes % 60, 0) || ' 分'), ''), '0 小時')
      || CASE WHEN o.is_test THEN '（測試值）' ELSE '' END,
    'after', NULL, 'note', '資料初始化')))
  FROM hr.comp_leave_opening AS o;
  PERFORM set_config('hr.employee_actor', '', true);

  TRUNCATE TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
    hr.roster_member_submission, hr.roster_member_submission_event,
    hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
    hr.roster_approval_event, hr.roster_approval_dependency,
    hr.punch_correction, hr.punch_correction_break,
    hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
    hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening, hr.comp_leave_opening CONTINUE IDENTITY RESTRICT;

  DELETE FROM hr.approval_case_event AS e USING hr.approval_case AS a
  WHERE a.case_id = e.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case_step AS s USING hr.approval_case AS a
  WHERE a.case_id = s.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case AS a WHERE a.case_type <> 'profile_change';

  DELETE FROM hr.email_notification AS n WHERE n.notification_id <> ALL(kept_notifications);
  DELETE FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages);
  DELETE FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs);

  RETURN jsonb_build_object('counts', row_counts);
END;
$function$
;

DROP FUNCTION hr.roster_unit_sheet_send(integer, integer, date, jsonb, text, text, boolean, text);
DROP FUNCTION hr.roster_unit_order_save(integer, integer, integer[]);
DROP FUNCTION hr.roster_unit_sheet_save(integer, integer, date, integer, jsonb, jsonb);
DROP FUNCTION hr.roster_unit_sheet(integer, integer, date);
DROP FUNCTION hr.roster_unit_sheet_check(bigint);
DROP FUNCTION hr.roster_unit_sheet_days(integer, date);
DROP TABLE hr.roster_unit_plan;
DROP TABLE hr.roster_unit_order;

UPDATE hr.roster_member_submission SET status = 'withdrawn' WHERE status = 'replaced';
UPDATE hr.roster_member_submission_event SET action = 'withdraw' WHERE action = 'replace';
UPDATE hr.roster_approval_event SET action = 'withdraw' WHERE action = 'replace';
UPDATE hr.admin_identity_switch_action SET action = CASE action WHEN 'unitSend' THEN 'aggregate' ELSE 'saveDraft' END
  WHERE action IN ('unitSave', 'unitSend', 'unitOrder');
ALTER TABLE hr.roster_member_submission DROP CONSTRAINT roster_member_submission_status_check,
  ADD CONSTRAINT roster_member_submission_status_check CHECK (status IN ('submitted', 'withdrawn', 'returned'));
ALTER TABLE hr.roster_member_submission_event DROP CONSTRAINT roster_member_submission_event_action_check,
  ADD CONSTRAINT roster_member_submission_event_action_check CHECK (action IN ('submit', 'withdraw', 'return'));
ALTER TABLE hr.roster_approval_event DROP CONSTRAINT roster_approval_event_action_check,
  ADD CONSTRAINT roster_approval_event_action_check CHECK (action IN ('submit', 'withdraw', 'approve', 'return', 'reject',
    'effective', 'notify', 'reopen'));
ALTER TABLE hr.admin_identity_switch_action DROP CONSTRAINT admin_identity_switch_action_action_check,
  ADD CONSTRAINT admin_identity_switch_action_action_check CHECK (action IN ('saveDraft', 'deleteDraft', 'memberSubmit',
    'memberWithdraw', 'aggregate', 'withdraw', 'approve', 'return', 'reject', 'returnMember'));

-- 預約休 already planned keeps showing; otherwise the row goes.
UPDATE hr.roster_shift_type SET is_active = false WHERE department_id IS NULL AND code = 'RQ';
DELETE FROM hr.roster_shift_type AS t WHERE t.department_id IS NULL AND t.code = 'RQ'
  AND NOT EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.shift_type_id = t.shift_type_id);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261227090000_add_unit_roster_sheet';
