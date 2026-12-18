-- Compensating script for 20261218100000_count_roster_waiting_across_months.
-- Run as the database owner in one transaction (psql -1), after moving the web back to a deployment that does not read
-- waitingMonths (主管簽核 before it counted every month). It puts back hr.roster_review_list as
-- 20261202012250_submit_roster_batches left it and drops hr.roster_review_waiting. No data changes.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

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
        WHEN u.stage_id IS NULL AND progress.body->>'status'<>'submitted'
          AND (progress.body->>'batchSize')::integer>0 THEN 'awaitingUnit'
        ELSE progress.body->>'status' END,
      'received',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'received')::integer END,
      'batchSize',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'batchSize')::integer END,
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

DROP FUNCTION hr.roster_review_waiting(integer);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261218100000_count_roster_waiting_across_months';
