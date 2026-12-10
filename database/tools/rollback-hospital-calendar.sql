-- Compensating script for 20261210180000_add_hospital_calendar.
-- Run as the database owner in one transaction (psql -1), after the web version without 全院行事曆 is deployed. It
-- removes the calendar's functions, triggers and tables, the "hospital_calendar" feature with its individual grants,
-- and the journal row. Every holiday, event and announcement and their history are deleted: export
-- hr.calendar_entry, hr.calendar_entry_change and the feature's rows in hr.access_feature_grant first if they must be
-- kept.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.calendar_change(bytea, jsonb), hr.calendar_overview(bytea, date), hr.calendar_month(date, boolean),
  hr.calendar_json_text(jsonb), hr.calendar_json_date(jsonb);
DROP TABLE hr.calendar_entry_change, hr.calendar_entry;
DROP FUNCTION hr.calendar_entry_record_change(), hr.calendar_entry_stamp();
DELETE FROM hr.access_feature_grant WHERE feature_key = 'hospital_calendar';
DELETE FROM hr.access_feature WHERE feature_key = 'hospital_calendar';

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261210180000_add_hospital_calendar';
