-- Compensating script for 20261210230000_add_my_profile.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment without
-- 我的資料. It drops the read-only entry point and removes the journal row. No table data is touched.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.my_profile(bytea);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261210230000_add_my_profile';
