-- Compensating script for 20261223130000_add_unit_attendance.
-- Run as the database owner in one transaction (psql -1), after the web version without 單位出勤 is deployed. It removes
-- the page's functions, its feature and the unitAttendance action, puts back the levels a feature may have, and removes
-- the journal row. It stops while anyone holds or held an individual grant: decide first what to do with those records.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $restore$
DECLARE
  source text := pg_get_functiondef('hr.admin_identity_switch_request(bytea,bytea,jsonb,integer,boolean)'::regprocedure);
  branch constant text := $branch$  IF operation='unitAttendance' THEN
    RETURN hr.unit_attendance(current_switch.target_employee_id,p_request);
  END IF;
$branch$;
BEGIN
  IF EXISTS (SELECT 1 FROM hr.access_feature_grant WHERE feature_key = 'unit_attendance') THEN
    RAISE EXCEPTION 'unit_attendance has individual grants; decide what to do with them first';
  END IF;
  IF strpos(source, branch) = 0 THEN
    RAISE EXCEPTION 'hr.admin_identity_switch_request has changed since 20261223130000; restore it by hand';
  END IF;
  EXECUTE replace(source, branch, '');
END;
$restore$;

DROP FUNCTION hr.my_unit_attendance(bytea, jsonb), hr.unit_attendance(integer, jsonb), hr.unit_attendance_scope(integer);
DELETE FROM hr.access_feature WHERE feature_key = 'unit_attendance';
ALTER TABLE hr.access_feature DROP CONSTRAINT access_feature_default_levels_check;
ALTER TABLE hr.access_feature ADD CONSTRAINT access_feature_default_levels_check
  CHECK (default_levels <@ ARRAY['executive', 'department', 'admin']::text[]);
COMMENT ON COLUMN hr.access_feature.default_levels IS '依職務可使用的層級：executive 院級、department 部級、admin 系統管理者';

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261223130000_add_unit_attendance';
