-- Compensating script for 20270105090000_show_unit_sheet_in_roster_review.
-- Run as the database owner in one transaction (psql -1), after the web version that shows the sheet in 主管簽核 is gone: it
-- needs the balances. It puts back hr.roster_review_month as it was, which keeps its owner and grants, and removes the
-- journal row. No data is changed.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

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
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
        JOIN hr.roster_version AS v USING(version_id) WHERE link.submission_id=r.submission_id AND v.status IN ('submitted','effective','superseded'))
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o WHERE o.department_id=p_unit),r.employee_id),
    r.employee_no,r.employee_id) FROM roster AS r),'[]'),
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

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'changes',changes,
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20270105090000_show_unit_sheet_in_roster_review';
