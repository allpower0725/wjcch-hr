-- Compensating script for 20261230090000_add_monthly_report.
-- Run as the database owner in one transaction (psql -1), after the web version without 月報與月結 is deployed. It removes
-- the page's functions, its feature and the journal row. It stops while anyone holds or held an individual grant: decide
-- first what to do with those records.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM hr.access_feature_grant WHERE feature_key = 'monthly_report') THEN
    RAISE EXCEPTION 'monthly_report has individual grants; decide what to do with them first';
  END IF;
END;
$grants$;

DROP FUNCTION hr.my_monthly_report(bytea, jsonb), hr.monthly_report(integer, jsonb);
DELETE FROM hr.access_feature WHERE feature_key = 'monthly_report';

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261230090000_add_monthly_report';
