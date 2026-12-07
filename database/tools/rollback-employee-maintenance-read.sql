-- Compensating script for 20261208110000_add_employee_maintenance_read.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment without the
-- employee maintenance page. It removes the read functions and the journal row; no data is changed.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.employee_maintenance_detail(bytea, integer), hr.employee_maintenance_list(bytea),
  hr.employee_maintenance_record(integer), hr.employee_maintenance_overview(integer);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261208110000_add_employee_maintenance_read';
