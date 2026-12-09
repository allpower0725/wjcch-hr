-- Compensating script for 20261209200000_add_punch_roster_check.
-- Run as the database owner in one transaction (psql -1), after the web version without 卡機名單查核 is deployed. It
-- removes the check's three read-only functions and the journal row. The migration wrote no rows, so nothing else
-- needs to be restored or exported.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.admin_punch_roster_check(bytea), hr.punch_roster_findings(), hr.punch_name_key(text);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261209200000_add_punch_roster_check';
