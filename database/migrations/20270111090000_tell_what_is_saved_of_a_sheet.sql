SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 班表編輯 tells whoever sends a unit that 全單位排班 holds saved changes not yet sent: how many people and days, who saved them and when.
-- * roster_approval_request adds unitPlan to its state answer, for them only. The rest of the answer is as before.
-- * No row is written.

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
  result jsonb;
  sheet_month date;
BEGIN
  IF p_actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  IF operation='reviewAccess' THEN RETURN jsonb_build_object('canOpen',hr.roster_review_access(p_actor)); END IF;
  IF operation='reviewCase' THEN RETURN hr.roster_review_case(p_actor,(p_request->>'caseId')::bigint); END IF;
  IF operation='reviewInbox' THEN RETURN hr.roster_review_inbox(p_actor); END IF;
  IF operation IN ('state','memberSubmit','aggregate','preview','previewActors','reviewMonth',
    'unitSheet','unitSave','unitSend','unitOrder','autoRead','autoSetting','autoRun') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','memberSubmit','aggregate','queue','reviewUnits','reviewMonth',
    'unitSheet','unitSave','unitSend','unitOrder','autoRead','autoSetting','autoRun') THEN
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
  IF operation='state' THEN
    result:=hr.roster_packet_state(p_actor,unit_id,month_start,p_due_day);
    IF NOT result?'error' THEN
      result:=result||jsonb_build_object('canArrange',hr.roster_unit_can_submit(p_actor,unit_id),'order',(
        SELECT to_jsonb(o.employee_ids) FROM hr.roster_unit_order AS o WHERE o.department_id=unit_id));
      IF result->'canArrange'='true'::jsonb THEN
        -- What is saved on 全單位排班 and not sent, for whoever sends the unit; people who left it since are not counted.
        sheet_month:=month_start;
        result:=result||jsonb_build_object('unitPlan',(
          SELECT jsonb_build_object('people',count(DISTINCT c->>'employeeId'),'days',count(*),'savedAt',p.updated_at,'savedBy',
            (SELECT e.name FROM hr.employee AS e WHERE e.employee_id=p.updated_by_employee_id))
          FROM hr.roster_unit_plan AS p CROSS JOIN LATERAL jsonb_array_elements(p.changes) AS c
          JOIN hr.employee AS m ON m.employee_id=(c->>'employeeId')::integer AND m.department_id=unit_id AND m.employment_status='active'
          WHERE p.department_id=unit_id AND p.month_start=sheet_month GROUP BY p.updated_at,p.updated_by_employee_id));
      END IF;
    END IF;
    RETURN result;
  END IF;
  IF operation='unitSheet' THEN RETURN hr.roster_unit_sheet(p_actor,unit_id,month_start); END IF;
  IF operation='autoRead' THEN
    RETURN hr.roster_auto_read(p_actor,unit_id,month_start,p_request->'history'='true'::jsonb);
  END IF;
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

  IF operation IN ('unitSave','unitSend') AND (
    jsonb_typeof(p_request->'changes') IS DISTINCT FROM 'array' OR jsonb_array_length(p_request->'changes')>6200
    OR (SELECT count(*)<>count(DISTINCT (c->>'employeeId',c->>'date')) FROM jsonb_array_elements(p_request->'changes') AS c)
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_request->'changes') AS c
      WHERE NOT EXISTS (SELECT 1 FROM hr.employee AS e WHERE e.employee_id=(c->>'employeeId')::integer
          AND e.department_id=unit_id AND e.employment_status='active')
        OR coalesce((c->>'date')::date NOT BETWEEN month_start AND (month_start+interval '1 month')::date-1,true)
        OR coalesce(c->>'kind','work') NOT IN ('work','off') OR (c->>'kind' IS NULL)<>(c->>'code' IS NULL)
        OR char_length(c->>'code')>12 OR char_length(c->>'note')>100
        OR jsonb_typeof(c->'starts') IS DISTINCT FROM 'array' OR jsonb_typeof(c->'ends') IS DISTINCT FROM 'array'
        OR jsonb_array_length(c->'starts')<>jsonb_array_length(c->'ends')
        OR (jsonb_array_length(c->'starts')>0)<>(c->>'kind' IS NOT DISTINCT FROM 'work')
        OR EXISTS (
          SELECT 1 FROM (
            SELECT s.first::integer AS first,e.last::integer AS last,
              lag(e.last::integer) OVER (ORDER BY s.first::integer) AS previous
            FROM jsonb_array_elements_text(c->'starts') WITH ORDINALITY AS s(first,n)
            JOIN jsonb_array_elements_text(c->'ends') WITH ORDINALITY AS e(last,n) USING(n)
          ) AS part WHERE part.first<0 OR part.last>2879 OR part.first>=part.last OR part.first<part.previous
        )
    )
  ) THEN RETURN hr.roster_approval_error(422,'班表內容或單位成員已變更，請重新載入後核對。'); END IF;
  -- 請假 and 調班 take each person's lock before the roster's.
  IF operation IN ('unitSend','aggregate') THEN
    PERFORM pg_advisory_xact_lock(7101,p.employee_id) FROM (
      SELECT e.employee_id FROM hr.employee AS e WHERE e.department_id=unit_id ORDER BY e.employee_id
    ) AS p;
  END IF;
  IF operation='autoSetting' THEN
    RETURN hr.roster_auto_setting_save(p_actor,unit_id,(p_request->>'revision')::integer,p_request->'setting');
  END IF;
  IF operation='autoRun' THEN RETURN hr.roster_auto_run_save(p_actor,unit_id,month_start,p_request->'run'); END IF;
  PERFORM pg_advisory_xact_lock(8292,1);
  IF operation='unitSave' THEN
    IF jsonb_typeof(p_request->'keys') IS DISTINCT FROM 'object' THEN
      RETURN hr.roster_approval_error(422,'班表內容或單位成員已變更，請重新載入後核對。');
    END IF;
    RETURN hr.roster_unit_sheet_save(p_actor,unit_id,month_start,(p_request->>'revision')::integer,p_request->'changes',
      p_request->'keys');
  END IF;
  IF operation='unitOrder' THEN
    RETURN hr.roster_unit_order_save(p_actor,unit_id,ARRAY(
      SELECT x::integer FROM jsonb_array_elements_text(p_request->'employeeIds') WITH ORDINALITY AS t(x,n) ORDER BY n));
  END IF;
  IF operation='unitSend' THEN
    sheet_month:=month_start;
    -- Sending removes the changes kept on the sheet, so they have to be the ones the sender saw. A page from before this check
    -- names no revision and sends as it did.
    IF p_request->>'revision' IS NOT NULL AND hr.roster_unit_can_submit(p_actor,unit_id)
      AND (p_request->>'revision')::integer IS DISTINCT FROM coalesce((SELECT p.revision FROM hr.roster_unit_plan AS p
        WHERE p.department_id=unit_id AND p.month_start=sheet_month),0) THEN
      RETURN hr.roster_approval_error(409,'這張班表的編輯已在其他地方更新，請重新載入。') || '{"stale":true}';
    END IF;
    RETURN hr.roster_unit_sheet_send(p_actor,unit_id,month_start,p_request->'changes',p_request->>'baseKey',hospital_action,
      p_request->'approveOnSubmit'='true'::jsonb,reason);
  END IF;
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
EXCEPTION WHEN invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$function$
;

RESET ROLE;
