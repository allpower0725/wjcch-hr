SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer,p_unit integer,p_month date)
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
    SELECT owner.department_id, r.lower_steps, r.hospital_person,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,route.hospital_person,
      route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN latest_case.status IN ('submitted','effective') THEN NULL
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN progress.total=0 THEN '此單位沒有應排人員。'
        WHEN progress.received<progress.total THEN '此單位尚有個人班表未送出或待修正。'
        WHEN progress.available<progress.total THEN '此單位已有個人班表納入其他案件，請核對送出紀錄。'
      END AS reason
    FROM progress CROSS JOIN route LEFT JOIN latest_case ON true
  ), result AS (
    SELECT *,status IS DISTINCT FROM 'submitted' AND status IS DISTINCT FROM 'effective' AND reason IS NULL AS can_submit
    FROM stage
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status IN ('submitted','effective') THEN status
      WHEN reason IS NULL THEN 'ready' WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      ELSE 'draft' END,
    'canSubmit',can_submit,'needsHospitalAction',coalesce(needs_choice,false),'reason',reason,
    'hospitalRecipient',CASE WHEN can_submit AND needs_choice THEN (
      SELECT jsonb_build_object('employee',e.name,'title',j.name)
      FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employee_id=hospital_person
    ) END)
  FROM result
$$;

RESET ROLE;
