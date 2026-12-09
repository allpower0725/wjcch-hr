-- Compensating script for 20261209210000_add_my_attendance.
-- Run as the database owner in one transaction (psql -1), after the web version without 我的打卡紀錄 is deployed. It
-- removes the two read-only attendance functions and the journal row. The migration wrote no rows, so nothing else
-- needs to be restored or exported.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.my_attendance(bytea, date), hr.attendance_shifts(integer, date, date);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261209210000_add_my_attendance';
