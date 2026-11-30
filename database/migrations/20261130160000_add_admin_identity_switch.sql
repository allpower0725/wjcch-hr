SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE TABLE hr.admin_identity_switch (
  switch_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operator_employee_id integer NOT NULL REFERENCES hr.employee,
  target_employee_id integer NOT NULL REFERENCES hr.employee,
  login_hash bytea NOT NULL CHECK (octet_length(login_hash)=32),
  switch_hash bytea NOT NULL UNIQUE CHECK (octet_length(switch_hash)=32),
  started_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at>started_at),
  ended_at timestamptz CHECK (ended_at>=started_at),
  CHECK (operator_employee_id<>target_employee_id AND login_hash<>switch_hash)
);
CREATE UNIQUE INDEX uq_admin_identity_switch_current ON hr.admin_identity_switch(login_hash) WHERE ended_at IS NULL;
CREATE INDEX ix_admin_identity_switch_operator ON hr.admin_identity_switch(operator_employee_id,started_at);
CREATE INDEX ix_admin_identity_switch_target ON hr.admin_identity_switch(target_employee_id);
ALTER TABLE hr.admin_identity_switch ENABLE ROW LEVEL SECURITY;

CREATE TABLE hr.admin_identity_switch_action (
  action_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  switch_id bigint NOT NULL REFERENCES hr.admin_identity_switch,
  action text NOT NULL CHECK (action IN ('saveDraft','deleteDraft','memberSubmit','memberWithdraw','aggregate',
    'withdraw','approve','return','reject','returnMember')),
  operated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  department_id integer NOT NULL REFERENCES hr.department,
  month_start date NOT NULL CHECK (extract(day FROM month_start)=1),
  employee_id integer REFERENCES hr.employee,
  affected_dates date[],
  roster_version_id bigint,
  member_submission_id bigint,
  case_id bigint
);
CREATE INDEX ix_admin_identity_switch_action_history ON hr.admin_identity_switch_action(switch_id,action_id);
CREATE INDEX ix_admin_identity_switch_action_month ON hr.admin_identity_switch_action(month_start,department_id);
ALTER TABLE hr.admin_identity_switch_action ENABLE ROW LEVEL SECURITY;

ALTER TABLE hr.roster_member_submission_event ADD COLUMN identity_switch_action_id bigint REFERENCES hr.admin_identity_switch_action;
ALTER TABLE hr.roster_approval_event ADD COLUMN identity_switch_action_id bigint REFERENCES hr.admin_identity_switch_action;
CREATE INDEX ix_roster_member_event_switch_action ON hr.roster_member_submission_event(identity_switch_action_id) WHERE identity_switch_action_id IS NOT NULL;
CREATE INDEX ix_roster_approval_event_switch_action ON hr.roster_approval_event(identity_switch_action_id) WHERE identity_switch_action_id IS NOT NULL;

CREATE FUNCTION hr.admin_switch_person(p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('employeeId',e.employee_id,'employeeNo',e.employee_no,'name',e.name,'department',d.name,
    'jobTitle',j.name,'canReview',hr.roster_review_access(e.employee_id))
  FROM hr.employee AS e JOIN hr.department AS d USING(department_id) LEFT JOIN hr.job_title AS j USING(job_title_id)
  WHERE e.employee_id=p_employee AND e.employment_status='active' AND d.is_active
$$;

CREATE FUNCTION hr.admin_switch_workspace(p_actor integer,p_unit integer,p_hospital_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH viewer AS (
    SELECT employee_id,department_id FROM hr.employee WHERE employee_id=p_actor AND employment_status='active'
  ), scope AS (
    SELECT d.department_id,d.name,d.sort_order,hr.roster_review_unit_label(d.department_id) AS label,
      hr.has_system_admin_grant(p_actor) OR EXISTS (
        SELECT 1 FROM hr.roster_approval_path(d.department_id) AS p
        JOIN hr.approval_active_assignments() AS a USING(department_id) WHERE a.employee_id=p_actor
      ) AS manages
    FROM hr.department AS d CROSS JOIN viewer AS v
    WHERE hr.roster_approval_scope(p_actor,d.department_id)
      AND (NOT p_hospital_only OR EXISTS(
        SELECT 1 FROM hr.roster_approval_path(d.department_id) AS p WHERE p.department_id=1
      ))
  ), selected AS (
    SELECT s.* FROM scope AS s CROSS JOIN viewer AS v
    WHERE p_unit IS NULL OR s.department_id=p_unit
    ORDER BY (s.department_id=v.department_id) DESC,s.sort_order,s.label,s.department_id LIMIT 1
  )
  SELECT jsonb_build_object('viewerId',v.employee_id,'selectedUnitId',(SELECT department_id FROM selected),
    'units',coalesce((SELECT jsonb_agg(jsonb_build_object('id',s.department_id,'name',s.name,'label',s.label)
      ORDER BY s.sort_order,s.label,s.department_id) FROM scope AS s),'[]'),
    'people',coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId',e.employee_id,'employeeNo',e.employee_no,
      'name',e.name,'jobTitle',j.name) ORDER BY e.employee_no,e.employee_id)
      FROM selected AS s JOIN hr.employee AS e USING(department_id) LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employment_status='active' AND (s.manages OR e.employee_id=v.employee_id)),'[]'))
  FROM viewer AS v
$$;

CREATE FUNCTION hr.admin_switch_draft(p_actor integer,p_unit integer,p_month date,p_hospital_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH scoped AS (
    SELECT hr.admin_switch_workspace(p_actor,p_unit,p_hospital_only) AS workspace
  ), versions AS (
    SELECT DISTINCT ON (v.month_start) v.version_id,v.month_start,v.revision FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.status IN ('draft','submitted','effective')
      AND v.month_start BETWEEN (p_month-interval '1 month')::date AND (p_month+interval '1 month')::date
    ORDER BY v.month_start,(v.status IN ('draft','submitted')) DESC,v.version_no DESC
  )
  SELECT jsonb_build_object('revision',coalesce((SELECT revision FROM versions WHERE month_start=p_month),0),
    'shifts',hr.roster_shift_options(),
    'days',coalesce((SELECT jsonb_agg(d.day ORDER BY d.day->>'date',p.person->>'employeeId')
      FROM versions AS v CROSS JOIN LATERAL jsonb_array_elements(s.workspace->'people') AS p(person)
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id,(p.person->>'employeeId')::integer)) AS d(day)
      WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7),'[]'))
  FROM scoped AS s WHERE (s.workspace->>'selectedUnitId')::integer=p_unit
$$;

CREATE FUNCTION hr.admin_switch_write(p_switch hr.admin_identity_switch,p_request jsonb,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
$$;

CREATE FUNCTION hr.admin_identity_switch_request(p_login bytea,p_switch bytea,p_request jsonb,p_due_day integer,p_hospital_only boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
    'withdraw','approve','return','reject','returnMember');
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
  IF operation='draft' THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
    result:=hr.admin_switch_draft(current_switch.target_employee_id,(p_request->>'unitId')::integer,period,p_hospital_only);
    RETURN coalesce(result,hr.roster_approval_error(404,'找不到可查看的排班單位。'));
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase') THEN
    RETURN hr.roster_approval_request(current_switch.target_employee_id,p_request,p_due_day);
  END IF;
  IF writes THEN
    IF p_request->>'switchId' IS DISTINCT FROM current_switch.switch_id::text THEN
      RETURN hr.roster_approval_error(409,'驗收身分已變更，請重新載入再操作。');
    END IF;
    RETURN hr.admin_switch_write(current_switch,p_request,p_due_day);
  END IF;
  RETURN hr.roster_approval_error(400,'無法執行此驗收操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422,'驗收操作資料格式有誤。');
END;
$$;

CREATE FUNCTION hr.admin_identity_switch_web(p_login bytea,p_switch bytea,p_request jsonb,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM hr.line_web_pilot_identity(p_login)) THEN
    RETURN hr.roster_approval_error(401,'請重新登入。');
  END IF;
  RETURN hr.admin_identity_switch_request(p_login,p_switch,p_request,p_due_day,true);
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
    SELECT jsonb_agg(raw.event || CASE WHEN e.employee_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
      'operatedBy',e.name,'operatorNo',e.employee_no) END ORDER BY raw.ordinality)
    FROM jsonb_array_elements(detail->'events') WITH ORDINALITY AS raw(event,ordinality)
    JOIN hr.roster_approval_event AS original ON original.event_id=(raw.event->>'id')::bigint AND original.case_id=p_case
    LEFT JOIN hr.admin_identity_switch_action AS operation ON operation.action_id=original.identity_switch_action_id
    LEFT JOIN hr.admin_identity_switch AS s USING(switch_id)
    LEFT JOIN hr.employee AS e ON e.employee_id=s.operator_employee_id
  ),'[]'));
END;
$$;

DO $permissions$
DECLARE
  principals text:='PUBLIC';
  principal name;
  signatures text;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'hr_collector','anon','authenticated','service_role','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot'
  ) LOOP
    principals:=principals||', '||quote_ident(principal);
  END LOOP;
  SELECT string_agg(format('hr.%I(%s)',p.proname,pg_get_function_identity_arguments(p.oid)),', ') INTO signatures
  FROM pg_proc AS p WHERE p.pronamespace='hr'::regnamespace
    AND (p.proname LIKE 'admin_switch_%' OR p.proname LIKE 'admin_identity_switch_%');
  EXECUTE 'REVOKE ALL ON FUNCTION '||signatures||' FROM '||principals;
  EXECUTE 'REVOKE ALL ON TABLE hr.admin_identity_switch,hr.admin_identity_switch_action FROM '||principals;
  EXECUTE 'REVOKE ALL ON SEQUENCE hr.admin_identity_switch_switch_id_seq,hr.admin_identity_switch_action_action_id_seq FROM '||principals;
  IF to_regrole('hr_web_pilot') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION hr.admin_identity_switch_web(bytea,bytea,jsonb,integer) TO hr_web_pilot';
  END IF;
END;
$permissions$;

RESET ROLE;
