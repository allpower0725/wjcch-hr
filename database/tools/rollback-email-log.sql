-- Compensating script for 20261218150000_add_email_log.
-- Run as the database owner in one transaction (psql -1), after moving the web back to a deployment without 發信紀錄.
-- It drops the read function of 發信紀錄; the runs, messages and notifications stay, and the hourly email keeps going.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.admin_email_log(bytea, jsonb);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261218150000_add_email_log';
