SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION hr.roster_review_pending(p_actor integer,p_month date)
RETURNS TABLE(case_id bigint,department_ids integer[])
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT a.case_id,s.department_ids
  FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
  JOIN LATERAL (
    SELECT s.* FROM hr.roster_approval_step AS s
    WHERE s.case_id=a.case_id AND s.status='waiting' AND s.action='approve'
    ORDER BY s.position LIMIT 1
  ) AS s ON s.employee_id=p_actor
  WHERE v.status='submitted' AND (p_month IS NULL OR v.month_start=p_month)
    AND CASE WHEN a.workflow_mode='aggregate' THEN hr.roster_packet_can_return(p_actor,a.case_id)
      ELSE a.block_reason IS NULL AND hr.roster_approval_step_active(s.employee_id,s.department_ids,s.hospital_role) END
$$;

CREATE FUNCTION hr.roster_review_notice(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_step AS s
    WHERE s.case_id=p_case AND s.employee_id=p_actor AND s.action='notify' AND s.status='notified'
  )
$$;

CREATE FUNCTION hr.roster_review_access(p_actor integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM hr.approval_active_assignments() AS a WHERE a.employee_id=p_actor)
    OR EXISTS(SELECT 1 FROM hr.roster_review_pending(p_actor,NULL))
    OR EXISTS(SELECT 1 FROM hr.roster_approval_step AS s
      WHERE s.employee_id=p_actor AND s.action='notify' AND s.status='notified')
$$;

CREATE FUNCTION hr.roster_review_case_access(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT hr.roster_review_notice(p_actor,p_case) OR EXISTS (
    SELECT 1 FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE a.case_id=p_case AND (
      (a.submitted_by=p_actor AND hr.roster_packet_can_send(p_actor,v.department_id))
      OR EXISTS(SELECT 1 FROM hr.roster_review_pending(p_actor,v.month_start) AS p WHERE p.case_id=a.case_id)
      OR EXISTS(SELECT 1 FROM hr.roster_approval_step AS s
        WHERE s.case_id=a.case_id AND s.employee_id=p_actor AND s.action='approve' AND s.status='approved'
          AND hr.roster_approval_step_active(s.employee_id,s.department_ids,s.hospital_role))
    )
  )
$$;

CREATE FUNCTION hr.roster_review_case_units(p_case bigint)
RETURNS TABLE(unit_id integer)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT m.department_id FROM hr.roster_packet_tree(p_case,true) AS tree
  JOIN hr.roster_approval_case_member AS link USING(case_id)
  JOIN hr.roster_member_submission AS m USING(submission_id)
  UNION
  SELECT v.department_id FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
  WHERE a.case_id=p_case AND a.workflow_mode='legacy'
$$;

CREATE FUNCTION hr.roster_review_unit_label(p_unit integer)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(string_agg(d.name,'／' ORDER BY p.depth DESC) FILTER (WHERE p.department_id<>1),
    (SELECT name FROM hr.department WHERE department_id=p_unit))
  FROM hr.roster_approval_path(p_unit) AS p JOIN hr.department AS d USING(department_id)
$$;

CREATE FUNCTION hr.roster_review_units(p_actor integer,p_month date)
RETURNS TABLE(unit_id integer,unit text,label text,stage_id integer,case_id bigint,sort_order integer)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH staffed AS (
    SELECT d.department_id,d.name,d.sort_order,hr.roster_packet_owner(d.department_id,0) AS owner
    FROM hr.department AS d WHERE d.is_active AND EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE e.department_id=d.department_id AND e.employment_status='active'
    )
  ), pending AS (
    SELECT DISTINCT ON (u.unit_id) u.unit_id,p.case_id,
      (SELECT a.department_id FROM unnest(p.department_ids) AS a(department_id)
        WHERE c.workflow_mode='aggregate' AND a.department_id<>1
          AND hr.roster_packet_can_send(p_actor,a.department_id) LIMIT 1) AS stage_id
    FROM hr.roster_review_pending(p_actor,p_month) AS p
    JOIN hr.roster_approval_case AS c USING(case_id)
    CROSS JOIN LATERAL hr.roster_review_case_units(p.case_id) AS u
    ORDER BY u.unit_id,p.case_id DESC
  )
  SELECT s.department_id,s.name::text,hr.roster_review_unit_label(s.department_id),
    CASE WHEN hr.roster_packet_can_send(p_actor,s.owner) THEN s.owner ELSE p.stage_id END,p.case_id,s.sort_order::integer
  FROM staffed AS s LEFT JOIN pending AS p ON p.unit_id=s.department_id
  WHERE p.case_id IS NOT NULL OR hr.roster_packet_can_send(p_actor,s.owner)
$$;

CREATE FUNCTION hr.roster_review_list(p_actor integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH inbox AS (
    SELECT a.case_id,v.status,a.submitted_at FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE v.month_start=p_month AND (hr.roster_review_notice(p_actor,a.case_id) OR EXISTS (
      SELECT 1 FROM hr.roster_review_pending(p_actor,p_month) AS p WHERE p.case_id=a.case_id
    )) ORDER BY (v.status='submitted') DESC,a.submitted_at DESC,a.case_id DESC LIMIT 100
  )
  SELECT jsonb_build_object('canOpen',hr.roster_review_access(p_actor),'units',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',u.unit_id,'name',u.unit,'label',u.label)
      ORDER BY u.sort_order,u.unit,u.unit_id) FROM hr.roster_review_units(p_actor,p_month) AS u
  ),'[]'),'cards',coalesce((
    SELECT jsonb_agg(hr.roster_approval_card(p_actor,i.case_id)||jsonb_build_object('sourceUnits',coalesce((
      SELECT jsonb_agg(d.name ORDER BY d.sort_order,d.department_id) FROM hr.roster_review_case_units(i.case_id) AS u
      JOIN hr.department AS d ON d.department_id=u.unit_id
    ),'[]')) ORDER BY (i.status='submitted') DESC,i.submitted_at DESC,i.case_id DESC) FROM inbox AS i
  ),'[]'))
$$;

CREATE FUNCTION hr.roster_review_month(p_actor integer,p_unit integer,p_month date,p_case bigint)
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

  IF selected.stage_id IS NOT NULL THEN
    stage:=hr.roster_packet_status(p_actor,selected.stage_id,p_month);
    stage:=(stage-'members'-'children')||jsonb_build_object(
      'batchUnits',coalesce((SELECT jsonb_agg(q.name ORDER BY q.sort_order,q.department_id) FROM (
        SELECT DISTINCT d.department_id,d.name,d.sort_order FROM hr.department AS d WHERE d.department_id IN (
          SELECT m.department_id FROM hr.roster_packet_members(selected.stage_id,p_month) AS m
          UNION SELECT u.unit_id FROM hr.roster_packet_children(p_actor,selected.stage_id,p_month) AS child
            CROSS JOIN LATERAL hr.roster_review_case_units(child.case_id) AS u WHERE child.accepted
        )
      ) AS q),'[]'),
      'childTotal',jsonb_array_length(stage->'children'),
      'childReady',(SELECT count(*) FROM jsonb_array_elements(stage->'children') AS c
        WHERE c->>'status' IN ('submitted','effective')));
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
      AND hr.roster_packet_can_send(p_actor,selected.stage_id) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'shifts',hr.roster_shift_options(),'stage',stage,'caseId',source_case::text);
END;
$$;

CREATE FUNCTION hr.roster_review_case(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  IF NOT hr.roster_review_case_access(p_actor,p_case) THEN
    RETURN hr.roster_approval_error(404,'找不到可查看的班表簽核案件。');
  END IF;
  RETURN (hr.roster_approval_detail(p_actor,p_case)-'days')||jsonb_build_object('units',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',d.department_id,'name',d.name,'label',hr.roster_review_unit_label(d.department_id))
      ORDER BY d.sort_order,d.department_id)
    FROM hr.roster_review_case_units(p_case) AS u JOIN hr.department AS d ON d.department_id=u.unit_id
  ),'[]'));
END;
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
  IF operation='aggregate' THEN RETURN hr.roster_packet_submit(p_actor,unit_id,month_start,p_due_day,hospital_action); END IF;
  IF operation='returnMember' THEN RETURN hr.roster_packet_return_member(p_actor,submission_id,reason); END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='aggregate') THEN
      RETURN hr.roster_packet_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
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
  FROM pg_proc AS p WHERE p.pronamespace='hr'::regnamespace AND p.proname LIKE 'roster_review_%';
  EXECUTE 'REVOKE ALL ON FUNCTION '||signatures||' FROM '||principals;
END;
$permissions$;

RESET ROLE;
