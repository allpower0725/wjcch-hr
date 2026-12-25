SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 主管簽核 shows a unit's roster as the sheet of 全單位排班.
-- * hr.roster_review_month also returns what the sheet counts with: each person's 特休 and 補休 before the days shown, the last
--   day of the month before, and 值班 on shifts wholly on leave. Its signature, grants and the rest of its answer are the same.
-- * Whoever may open the roster there now sees these balances, as whoever arranges it does.
-- * No table, roster or case is changed.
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
  before_version bigint;
  changes jsonb;
  month_before jsonb;
  duty_leave jsonb;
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

  -- The roster in force that this one would change, or did.
  SELECT v.version_id INTO before_version FROM hr.roster_version AS v
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.effective_at IS NOT NULL AND v.version_no<coalesce((
    SELECT own.version_no FROM hr.roster_approval_case AS a JOIN hr.roster_version AS own USING(version_id)
    WHERE a.case_id=source_case AND own.department_id=p_unit),2147483647)
  ORDER BY v.version_no DESC LIMIT 1;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), sheet AS (
    SELECT s.* FROM hr.roster_unit_sheet_days(p_unit,p_month) AS s WHERE source_case IS NULL
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,coalesce(s.submission_id,m.submission_id) AS submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(coalesce(s.version_id,m.version_id),e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    LEFT JOIN sheet AS s ON s.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  ), counted AS (
    -- The days of 特休假 and 補休假 the balances have taken off for this month already, as hr.roster_planned_leave counts them,
    -- given back so that the page can take off the days it shows, also those of a case the roster in force differs from.
    SELECT r.employee_id,d.shift_code AS code,count(DISTINCT d.work_date) AS days
    FROM roster AS r JOIN hr.employee AS e USING(employee_id)
    JOIN hr.roster_day AS d ON d.employee_id=r.employee_id AND d.day_kind='off' AND d.shift_code IN ('AL','CL')
    JOIN hr.roster_version AS v ON v.version_id=d.version_id AND v.department_id=p_unit AND v.month_start=p_month
    WHERE (v.status IN ('effective','submitted')
        OR (v.status='draft' AND e.department_id=p_unit
          AND p_month>=date_trunc('month',statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date)
        OR (v.status IN ('draft','returned','withdrawn') AND EXISTS (SELECT 1 FROM hr.roster_member_submission AS m
          WHERE m.version_id=v.version_id AND m.employee_id=r.employee_id AND m.status='submitted')))
      AND NOT (v.status='draft' AND EXISTS (
        SELECT 1 FROM hr.roster_version AS f JOIN hr.roster_day AS own ON own.version_id=f.version_id
        WHERE f.department_id=p_unit AND f.month_start=p_month AND f.status='effective' AND own.employee_id=r.employee_id))
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
        WHERE l.employee_id=d.employee_id AND l.by_day AND a.status='approved' AND NOT isempty(hr.leave_taken(l,d.work_date)))
    GROUP BY r.employee_id,d.shift_code
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
        JOIN hr.roster_version AS v USING(version_id) WHERE link.submission_id=r.submission_id AND v.status IN ('submitted','effective','superseded'))
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END,
    'annualLeave',jsonb_build_object('set',al.body->'set','openMinutes',(al.body->>'availableMinutes')::integer
      +480*coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id=r.employee_id AND c.code='AL'),0)),
    'compLeave',jsonb_build_object('set',cl.body->'set','openMinutes',(cl.body->>'availableMinutes')::integer
      +480*coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id=r.employee_id AND c.code='CL'),0))
  )) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o WHERE o.department_id=p_unit),r.employee_id),
    r.employee_no,r.employee_id) FROM roster AS r
    CROSS JOIN LATERAL (SELECT hr.annual_leave_balance(r.employee_id) AS body) AS al
    CROSS JOIN LATERAL (SELECT hr.comp_leave_balance(r.employee_id) AS body) AS cl),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]'),
  -- The days that differ from it, for people it has.
  coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId',r.employee_id,'date',c.date,'before',c.before,'after',c.after)
      ORDER BY c.date,r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL (SELECT hr.roster_member_snapshot(before_version,r.employee_id) AS days) AS old
    CROSS JOIN LATERAL (
      SELECT coalesce(o.day->>'date',n.day->>'date') AS date,o.day AS before,n.day AS after
      FROM jsonb_array_elements(old.days) AS o(day) FULL JOIN jsonb_array_elements(r.snapshot) AS n(day) ON o.day->>'date'=n.day->>'date'
      WHERE o.day-'shiftId' IS DISTINCT FROM n.day-'shiftId'
    ) AS c
    WHERE old.days<>'[]' AND coalesce(r.snapshot,'[]')<>'[]'),'[]') INTO members,days,changes;

  -- The last day of the month before: a night shift then still staffs the first.
  SELECT coalesce(jsonb_agg(day ORDER BY (m->>'employeeId')::integer),'[]') INTO month_before
  FROM hr.roster_version AS v CROSS JOIN jsonb_array_elements(members) AS m
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id,(m->>'employeeId')::integer)) AS day
  WHERE v.department_id=p_unit AND v.month_start=(p_month-interval '1 month')::date AND v.status='effective'
    AND (day->>'date')::date=p_month-1;

  -- 值班 on a shift in force that is wholly on leave: a 代班人 has it (covered) or nobody yet (open).
  SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('employeeId',d.employee_id,'date',s->>'date',
    'duty',CASE WHEN c.taken THEN 'covered' ELSE 'open' END)),'[]') INTO duty_leave
  FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id=v.version_id AND d.duty_version_id IS NOT NULL
  JOIN hr.leave_request AS l ON l.employee_id=d.employee_id AND NOT l.by_day
  JOIN hr.approval_case AS a ON a.case_id=l.case_id AND a.status IN ('submitted','approved')
  JOIN LATERAL jsonb_array_elements(l.shifts) AS s ON (s->>'date')::date=d.work_date AND s->>'whole'='true'
  CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM hr.leave_substitute AS b
    WHERE b.case_id=l.case_id AND b.work_date=d.work_date AND b.after_day ? 'duty') AS taken) AS c
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='effective' AND (NOT c.taken OR a.status='approved')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(members) AS m WHERE (m->>'employeeId')::integer=d.employee_id);

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'changes',changes,'before',month_before,'leaveDays',duty_leave,
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

RESET ROLE;
