SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 主管簽核 counts the rosters waiting on a manager in every month, not only the month on screen, and opens on the
-- earliest month with work waiting.
-- * hr.roster_review_waiting lists each month with work waiting on the actor and how much: units ready to send and
--   unit roster cases at the actor's step, not notices. It decides as hr.roster_review_list does for one month: a unit
--   counts when hr.roster_review_units gives it a stage (the actor is responsible for it and no case at the actor
--   covers it) and hr.roster_unit_stage calls it ready; a case counts when hr.roster_review_pending gives it and the
--   actor is not only notified of it.
-- * hr.roster_review_list adds waitingMonths ([{month: 'YYYY-MM', count}], earliest first); nothing else in it changes.
-- No table, data or permission of an existing object changes.

CREATE FUNCTION hr.roster_review_waiting(p_actor integer)
RETURNS TABLE(month_start date,waiting integer)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH pending AS (
    SELECT p.case_id,v.month_start FROM hr.roster_review_pending(p_actor,NULL) AS p
    JOIN hr.roster_approval_case AS a ON a.case_id=p.case_id JOIN hr.roster_version AS v ON v.version_id=a.version_id
  ), covered AS (
    SELECT DISTINCT p.month_start,u.unit_id FROM pending AS p CROSS JOIN LATERAL hr.roster_review_case_units(p.case_id) AS u
  ), responsible AS (
    -- The units hr.roster_review_units can give a stage, whatever the month: staffed, active and the actor's to send.
    SELECT d.department_id FROM hr.department AS d
    WHERE d.is_active AND EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE e.department_id=d.department_id AND e.employment_status='active'
    ) AND hr.roster_unit_can_submit(p_actor,d.department_id)
  ), months AS (
    -- A unit is ready only with a batch to send, and a batch is made of submissions not yet in a case.
    SELECT DISTINCT s.month_start FROM hr.roster_member_submission AS s
    WHERE s.status='submitted' AND NOT hr.roster_member_is_aggregated(s.submission_id)
  ), ready AS (
    SELECT m.month_start,count(*) AS units FROM months AS m CROSS JOIN responsible AS r
    WHERE NOT EXISTS (SELECT 1 FROM covered AS c WHERE c.month_start=m.month_start AND c.unit_id=r.department_id)
      AND CASE WHEN EXISTS (SELECT 1 FROM hr.roster_unit_batch(r.department_id,m.month_start))
        THEN hr.roster_unit_stage(p_actor,r.department_id,m.month_start)->>'status'='ready' ELSE false END
    GROUP BY m.month_start
  ), cases AS (
    SELECT p.month_start,count(*) AS cases FROM pending AS p WHERE NOT hr.roster_review_notice(p_actor,p.case_id)
    GROUP BY p.month_start
  )
  SELECT coalesce(r.month_start,c.month_start),(coalesce(r.units,0)+coalesce(c.cases,0))::integer
  FROM ready AS r FULL JOIN cases AS c ON c.month_start=r.month_start
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_list(p_actor integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH inbox AS (
    SELECT a.case_id,v.status,a.submitted_at FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE v.month_start=p_month AND (hr.roster_review_notice(p_actor,a.case_id) OR EXISTS (
      SELECT 1 FROM hr.roster_review_pending(p_actor,p_month) AS p WHERE p.case_id=a.case_id
    )) ORDER BY (v.status='submitted') DESC,a.submitted_at DESC,a.case_id DESC LIMIT 100
  )
  SELECT jsonb_build_object('canOpen',hr.roster_review_access(p_actor),'waitingMonths',coalesce((
    SELECT jsonb_agg(jsonb_build_object('month',to_char(w.month_start,'YYYY-MM'),'count',w.waiting) ORDER BY w.month_start)
    FROM hr.roster_review_waiting(p_actor) AS w
  ),'[]'),'units',coalesce((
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

-- Only hr.roster_review_list reaches the new function; the web roles cannot call it on its own.
DO $permissions$
DECLARE
  principal name;
BEGIN
  REVOKE ALL ON FUNCTION hr.roster_review_waiting(integer) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.roster_review_waiting(integer) FROM %I', principal);
  END LOOP;
END;
$permissions$;

RESET ROLE;
