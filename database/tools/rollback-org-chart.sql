-- Compensating script for 20261211160000_add_org_chart.
-- Run as the database owner in one transaction (psql -1), after the web version without 組織架構 is deployed. It
-- removes hr.org_chart, the "org_chart_export" feature and the journal row. No employee or unit data is touched.
-- Individual grants of the feature are not deleted silently: when any exist the script stops, so they can be listed
-- and confirmed first (SELECT * FROM hr.access_feature_grant WHERE feature_key = 'org_chart_export'), then deleted.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM hr.access_feature_grant WHERE feature_key = 'org_chart_export') THEN
    RAISE EXCEPTION '組織架構輸出仍有個別指定紀錄，請先列出並確認後刪除';
  END IF;
END;
$$;

DROP FUNCTION hr.org_chart(bytea);
DELETE FROM hr.access_feature WHERE feature_key = 'org_chart_export';

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261211160000_add_org_chart';
