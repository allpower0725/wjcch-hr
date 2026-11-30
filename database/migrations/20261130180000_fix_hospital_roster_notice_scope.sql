SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.approval_hospital_candidate(p_unit integer,p_case_type text,p_root_actor integer)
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
    IF selected IS NULL AND policy.hospital_role IS NOT NULL AND p_case_type='roster' AND NOT EXISTS (
      SELECT 1 FROM hr.approval_active_assignments() AS m
      WHERE m.department_id=1 AND m.role=policy.hospital_role
    ) THEN
      SELECT CASE WHEN count(DISTINCT m.employee_id)=1 THEN min(m.manager_id) END INTO selected
      FROM hr.approval_active_assignments() AS m WHERE m.department_id=1;
    END IF;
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

CREATE OR REPLACE FUNCTION hr.roster_review_units(p_actor integer,p_month date)
RETURNS TABLE(unit_id integer,unit text,label text,stage_id integer,case_id bigint,sort_order integer)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH hospital_view AS (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_active_assignments() AS m WHERE m.department_id=1 AND m.employee_id=p_actor
    ) AS allowed
  ), staffed AS (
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
  CROSS JOIN hospital_view AS h
  WHERE p.case_id IS NOT NULL OR s.responsible OR h.allowed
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
      'status',CASE WHEN u.case_id IS NOT NULL THEN 'submitted'
        WHEN u.stage_id IS NULL AND progress.body->>'status'='draft'
          AND (progress.body->>'total')::integer>0 AND progress.body->'total'=progress.body->'received'
        THEN 'awaitingUnit'
        ELSE progress.body->>'status' END,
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
  progress jsonb;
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
    IF source_case IS NULL THEN
      progress:=hr.roster_unit_stage(p_actor,p_unit,p_month);
      IF selected.stage_id IS NOT NULL THEN stage:=progress; END IF;
      IF progress->>'status' IN ('submitted','effective') THEN source_case:=(progress->>'caseId')::bigint; END IF;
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
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$$;

RESET ROLE;
