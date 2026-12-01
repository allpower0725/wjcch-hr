SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION hr.roster_review_year(p_actor integer,p_year integer,p_default_year integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  IF p_default_year IS NULL OR p_default_year NOT BETWEEN 1000 AND 9999
    OR p_year NOT BETWEEN 1000 AND 9999 THEN
    RETURN hr.roster_approval_error(400,'請檢查班表年度。');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active')
    OR NOT hr.roster_review_access(p_actor) THEN
    RETURN hr.roster_approval_error(403,'目前身分無法查看班表簽核。');
  END IF;

  RETURN (
    WITH pending AS MATERIALIZED (
      SELECT r.case_id,v.month_start,a.submitted_at
      FROM hr.roster_review_pending(p_actor,NULL) AS r
      JOIN hr.roster_approval_case AS a USING(case_id)
      JOIN hr.roster_version AS v USING(version_id)
    ), inbox AS MATERIALIZED (
      SELECT p.*,false AS notice FROM pending AS p
      UNION ALL
      SELECT a.case_id,v.month_start,a.submitted_at,true
      FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
      WHERE hr.roster_review_notice(p_actor,a.case_id)
        AND NOT EXISTS (SELECT 1 FROM pending AS p WHERE p.case_id=a.case_id)
    ), drafts AS MATERIALIZED (
      SELECT v.month_start,d.department_id,d.name,d.sort_order
      FROM hr.roster_version AS v JOIN hr.department AS d USING(department_id)
      WHERE v.status='draft' AND d.is_active AND hr.roster_unit_can_submit(p_actor,d.department_id)
    ), selection AS (
      SELECT coalesce(p_year,(SELECT extract(year FROM min(month_start))::integer FROM pending),p_default_year) AS year
    ), years AS (
      SELECT year FROM selection
      UNION SELECT p_default_year
      UNION SELECT extract(year FROM month_start)::integer FROM inbox
      UNION SELECT extract(year FROM month_start)::integer FROM drafts
    ), ready AS (
      SELECT d.*,stage.body FROM drafts AS d CROSS JOIN selection AS y
      CROSS JOIN LATERAL (SELECT hr.roster_unit_stage(p_actor,d.department_id,d.month_start) AS body) AS stage
      WHERE d.month_start>=make_date(y.year,1,1) AND d.month_start<make_date(y.year+1,1,1)
        AND stage.body->>'status'='ready'
        AND NOT EXISTS (
          SELECT 1 FROM pending AS p CROSS JOIN LATERAL hr.roster_review_case_units(p.case_id) AS u
          WHERE p.month_start=d.month_start AND u.unit_id=d.department_id
        )
    )
    SELECT jsonb_build_object(
      'year',y.year,
      'years',(SELECT jsonb_agg(year ORDER BY year DESC) FROM years),
      'readyUnits',coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id',d.department_id,'name',d.name,'label',hr.roster_review_unit_label(d.department_id),
        'month',to_char(d.month_start,'YYYY-MM'),'status','ready','received',d.body->'received','total',d.body->'total')
        ORDER BY d.month_start,d.sort_order,d.department_id) FROM ready AS d),'[]'),
      'cards',coalesce((SELECT jsonb_agg(hr.roster_approval_card(p_actor,i.case_id) || jsonb_build_object(
        'notice',i.notice,'sourceUnits',coalesce((SELECT jsonb_agg(d.name ORDER BY d.sort_order,d.department_id)
          FROM hr.roster_review_case_units(i.case_id) AS u JOIN hr.department AS d ON d.department_id=u.unit_id),'[]'))
        ORDER BY i.notice,i.month_start,i.submitted_at,i.case_id) FROM inbox AS i
        WHERE i.month_start>=make_date(y.year,1,1) AND i.month_start<make_date(y.year+1,1,1)),'[]')
    )
    FROM selection AS y
  );
END;
$$;

REVOKE ALL ON FUNCTION hr.roster_review_year(integer,integer,integer) FROM PUBLIC,hr_collector;

DO $web$
BEGIN
  IF to_regrole('hr_web_pilot') IS NULL THEN RETURN; END IF;

  EXECUTE $sql$
    CREATE FUNCTION hr.roster_review_year_web(p_login bytea,p_switch bytea,p_year integer,p_default_year integer)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
    DECLARE
      actor integer;
      identity jsonb;
    BEGIN
      SELECT employee_id INTO actor FROM hr.line_web_pilot_identity(p_login);
      IF actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
      IF p_switch IS NOT NULL THEN
        identity:=hr.admin_identity_switch_request(p_login,p_switch,'{"action":"status"}'::jsonb,25,true);
        IF identity?'error' THEN RETURN identity; END IF;
        actor:=(identity#>>'{person,employeeId}')::integer;
      END IF;
      RETURN hr.roster_review_year(actor,p_year,p_default_year);
    END;
    $body$
  $sql$;

  REVOKE ALL ON FUNCTION hr.roster_review_year(integer,integer,integer) FROM anon,authenticated,service_role,hr_web_pilot;
  REVOKE ALL ON FUNCTION hr.roster_review_year_web(bytea,bytea,integer,integer) FROM PUBLIC,anon,authenticated,service_role,hr_collector;
  GRANT EXECUTE ON FUNCTION hr.roster_review_year_web(bytea,bytea,integer,integer) TO hr_web_pilot;
END;
$web$;

RESET ROLE;
