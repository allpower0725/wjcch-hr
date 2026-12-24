SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 自動排班: on 全單位排班, whoever sends a unit's roster has the empty days of a month filled in.
-- * Table hr.roster_auto_setting holds which units may use it and what each needs: people per span of the day, rules, and who
--   works which shifts. hr.roster_auto_run keeps every draft made, to be compared later with the roster that came into force.
-- * A draft only goes onto the sheet on screen. No roster is written here, and none is read but those in force.
-- * Three new functions; the changed ones keep their signatures and grants.
-- * It opens for 呼吸照護組, where there is such a unit; the setting is left for its head to confirm.

CREATE TABLE hr.roster_auto_setting (
  department_id integer PRIMARY KEY REFERENCES hr.department(department_id) ON DELETE RESTRICT,
  is_open boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  -- {spans: [{start, end, need: [Monday to Sunday, holidays]}], maxRun, minRest, people: [{employeeId, mode, codes}]}; minutes.
  setting jsonb CHECK (jsonb_typeof(setting) = 'object'),
  updated_by_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT roster_auto_setting_updated_by_check CHECK (setting IS NULL OR updated_by_employee_id IS NOT NULL)
);
ALTER TABLE hr.roster_auto_setting ENABLE ROW LEVEL SECURITY;

CREATE TABLE hr.roster_auto_run (
  run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  department_id integer NOT NULL REFERENCES hr.department(department_id) ON DELETE RESTRICT,
  month_start date NOT NULL CHECK (extract(day FROM month_start) = 1),
  created_by_employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- The unit's setting then, and what each thing to avoid cost.
  setting jsonb NOT NULL CHECK (jsonb_typeof(setting) = 'object'),
  -- {employeeId: days}
  days_off jsonb NOT NULL CHECK (jsonb_typeof(days_off) = 'object'),
  -- [{employeeId, date, code}]: what was on the sheet already, and what was filled in.
  kept jsonb NOT NULL CHECK (jsonb_typeof(kept) = 'array'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'array'),
  -- [{date, start, end, missing}]
  shortages jsonb NOT NULL CHECK (jsonb_typeof(shortages) = 'array'),
  solve_ms integer NOT NULL CHECK (solve_ms >= 0)
);
ALTER TABLE hr.roster_auto_run ENABLE ROW LEVEL SECURITY;
CREATE INDEX roster_auto_run_unit_month_idx ON hr.roster_auto_run (department_id, month_start, created_at);

ALTER TABLE hr.admin_identity_switch_action DROP CONSTRAINT admin_identity_switch_action_action_check,
  ADD CONSTRAINT admin_identity_switch_action_action_check CHECK (action IN ('saveDraft', 'deleteDraft', 'memberSubmit', 'memberWithdraw', 'aggregate', 'withdraw', 'approve', 'return', 'reject',
    'returnMember', 'unitSave', 'unitSend', 'unitOrder', 'autoSetting', 'autoRun'));

-- Whether the unit may use it; with p_history also its setting, the month's newest draft, and what a setting is suggested from:
-- the rosters in force in the six months before, as [employee, date, code, starts, ends] in minutes from the day's midnight.
CREATE FUNCTION hr.roster_auto_read(p_actor integer, p_unit integer, p_month date, p_history boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_row hr.roster_auto_setting%ROWTYPE;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT s.* INTO v_row FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open;
  IF v_row.department_id IS NULL THEN RETURN jsonb_build_object('open', false); END IF;
  IF p_history IS NOT TRUE THEN RETURN jsonb_build_object('open', true); END IF;
  RETURN jsonb_build_object('open', true, 'revision', v_row.revision, 'setting', v_row.setting,
    'employment', (SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'from', e.hire_date, 'to', e.resign_date)
        ORDER BY e.employee_id), '[]'::jsonb)
      FROM hr.employee AS e WHERE e.department_id = p_unit AND e.employment_status = 'active'),
    'filled', (SELECT r.result FROM hr.roster_auto_run AS r WHERE r.department_id = p_unit AND r.month_start = p_month
      ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_array(d.employee_id, d.work_date,
          coalesce(d.shift_code, CASE d.day_kind WHEN 'work' THEN 'X' ELSE 'OFF' END), t.starts, t.ends) ORDER BY d.employee_id, d.work_date), '[]'::jsonb)
      FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
      JOIN hr.employee AS e ON e.employee_id = d.employee_id AND e.department_id = p_unit AND e.employment_status = 'active'
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(extract(epoch FROM (s.starts_at AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 ORDER BY s.segment_no),
            '[]'::jsonb) AS starts,
          coalesce(jsonb_agg(extract(epoch FROM (s.ends_at AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 ORDER BY s.segment_no),
            '[]'::jsonb) AS ends
        FROM hr.roster_day_segments(d) AS s) AS t
      WHERE v.department_id = p_unit AND v.status = 'effective' AND v.month_start < p_month
        AND v.month_start >= (p_month - interval '6 months')::date));
END;
$function$
;

CREATE FUNCTION hr.roster_auto_setting_save(p_actor integer, p_unit integer, p_revision integer, p_setting jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_row hr.roster_auto_setting%ROWTYPE;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT s.* INTO v_row FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open FOR UPDATE;
  IF v_row.department_id IS NULL THEN RETURN hr.roster_approval_error(403, '這個單位尚未開放自動排班。'); END IF;
  IF jsonb_typeof(p_setting) IS DISTINCT FROM 'object' THEN RETURN hr.roster_approval_error(422, '請檢查自動排班的單位設定。'); END IF;
  IF v_row.revision IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409, '單位設定已在其他地方更新，請重新開啟自動排班。');
  END IF;
  UPDATE hr.roster_auto_setting AS s SET revision = s.revision + 1, setting = p_setting, updated_by_employee_id = p_actor,
    updated_at = statement_timestamp()
  WHERE s.department_id = p_unit RETURNING s.* INTO v_row;
  RETURN jsonb_build_object('revision', v_row.revision);
END;
$function$
;

-- Keeps one draft as the website made it.
CREATE FUNCTION hr.roster_auto_run_save(p_actor integer, p_unit integer, p_month date, p_run jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_run bigint;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit AND s.is_open) THEN
    RETURN hr.roster_approval_error(403, '這個單位尚未開放自動排班。');
  END IF;
  INSERT INTO hr.roster_auto_run(department_id, month_start, created_by_employee_id, setting, days_off, kept, result, shortages, solve_ms)
  VALUES (p_unit, p_month, p_actor, p_run->'setting', p_run->'daysOff', p_run->'kept', p_run->'result', p_run->'shortages',
    (p_run->>'milliseconds')::integer)
  RETURNING run_id INTO v_run;
  RETURN jsonb_build_object('runId', v_run::text);
END;
$function$
;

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
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline','overtimeSubmit','overtimeWithdraw',
    'unitSave','unitSend','unitOrder','autoSetting','autoRun');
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
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase','reviewInbox','unitSheet','autoRead') THEN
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

-- The drafts go with the rosters; what the units set stays.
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
      hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan, hr.roster_auto_run,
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
    'roster_unit_plan', (SELECT count(*) FROM hr.roster_unit_plan),
    'roster_auto_run', (SELECT count(*) FROM hr.roster_auto_run),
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
    hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan, hr.roster_auto_run,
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

INSERT INTO hr.roster_auto_setting(department_id, is_open)
SELECT d.department_id, true FROM hr.department AS d WHERE d.name = '呼吸照護組' AND d.is_active;

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.roster_auto_setting', 'TABLE hr.roster_auto_run', 'SEQUENCE hr.roster_auto_run_run_id_seq',
    'FUNCTION hr.roster_auto_read(integer, integer, date, boolean)',
    'FUNCTION hr.roster_auto_setting_save(integer, integer, integer, jsonb)',
    'FUNCTION hr.roster_auto_run_save(integer, integer, date, jsonb)'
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
