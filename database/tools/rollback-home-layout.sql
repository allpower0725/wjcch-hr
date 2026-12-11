-- Compensating script for 20261211140000_add_home_layout.
-- Run as the database owner in one transaction (psql -1), after the web version without 首頁排序 is deployed. It
-- removes the two entry points, the saved orders and the journal row. The orders are only display preferences; export
-- hr.home_layout first if they should be kept.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.my_home_layout_save(bytea, text, text[]), hr.my_home_layout(bytea);
DROP TABLE hr.home_layout;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261211140000_add_home_layout';
