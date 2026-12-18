-- Compensating script for 20261218120000_add_email_notifications.
-- Run as the database owner in one transaction (psql -1), after moving the web back to a deployment without the
-- email-notifications schedule. It drops the three dispatch functions and the three email tables with every run,
-- message and notification they hold; no other object or row changes. With 發信紀錄 applied, run
-- rollback-email-log.sql first.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.email_dispatch_finish(bigint, jsonb);
DROP FUNCTION hr.email_dispatch_begin(bytea, text);
DROP FUNCTION hr.email_due_items();
DROP TABLE hr.email_notification;
DROP TABLE hr.email_message;
DROP TABLE hr.email_run;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261218120000_add_email_notifications';
