-- Compensating script for 20261208090000_add_feature_access.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment without
-- the feature access page. It restores hr.line_web_pilot_staff_role from 20261202082201, removes the feature
-- access functions and tables, and removes the journal row.
-- The feature list and every individual grant, with its history, are deleted. Export hr.access_feature_grant
-- first if it must be kept.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.line_web_pilot_staff_role(p_hash bytea)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN bool_or(a.department_id = 1) THEN 'executive'
    WHEN count(a.manager_id) > 0 THEN 'department'
    ELSE 'employee'
  END
  FROM hr.line_web_pilot_identity(p_hash) AS i
  LEFT JOIN hr.approval_active_assignments() AS a USING (employee_id)
  GROUP BY i.employee_id;
$$;

DROP FUNCTION hr.admin_access_feature_change(bytea, jsonb), hr.admin_access_features(bytea),
  hr.admin_access_overview(integer), hr.login_access_features(bytea), hr.access_feature_allowed(integer, text),
  hr.access_levels(integer);
DROP TABLE hr.access_feature_grant, hr.access_feature;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261208090000_add_feature_access';
