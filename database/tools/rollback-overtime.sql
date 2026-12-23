-- Compensating script for 20261224100000_add_overtime_requests.
-- Run as the database owner in one transaction (psql -1). First put back a web version without 加班. It drops the
-- overtime functions and tables, puts the two constraints back as they were and removes the journal row.
-- It stops while there is any overtime case or notification: decide what becomes of those records first.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $guard$
BEGIN
  LOCK TABLE hr.approval_case, hr.overtime_request, hr.overtime_correction, hr.email_notification IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM hr.approval_case WHERE case_type IN ('overtime', 'overtime_correction')) THEN
    RAISE EXCEPTION 'hr.approval_case holds overtime cases; export them and decide what becomes of them first';
  END IF;
  IF EXISTS (SELECT 1 FROM hr.email_notification WHERE kind IN ('overtime', 'overtime_correction')) THEN
    RAISE EXCEPTION 'hr.email_notification holds overtime notifications; export them and decide what becomes of them first';
  END IF;
END;
$guard$;

DROP FUNCTION hr.my_overtime_requests(bytea, jsonb);
DROP FUNCTION hr.overtime_request_request(integer, jsonb, bigint);
DROP FUNCTION hr.overtime_detail(integer, bigint);
DROP FUNCTION hr.overtime_card(bigint);
DROP FUNCTION hr.overtime_quote(integer, timestamptz, timestamptz, bigint);
DROP FUNCTION hr.overtime_usage(integer, date, integer);
DROP FUNCTION hr.overtime_start_date();
DROP FUNCTION hr.overtime_results(integer, date, date, bigint);
DROP FUNCTION hr.overtime_work_date(integer, timestamptz, timestamptz);
DROP TABLE hr.overtime_correction;
DROP TABLE hr.overtime_request;

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check CHECK (case_type = ANY (ARRAY[
  'punch_correction'::text, 'profile_change'::text, 'leave'::text, 'shift_swap'::text, 'leave_cancel'::text]));
ALTER TABLE hr.email_notification DROP CONSTRAINT email_notification_kind_check;
ALTER TABLE hr.email_notification ADD CONSTRAINT email_notification_kind_check CHECK (kind = ANY (ARRAY[
  'punch_correction'::text, 'leave'::text, 'shift_swap'::text, 'profile_change'::text, 'roster_approve'::text,
  'roster_send'::text, 'leave_confirm'::text, 'swap_confirm'::text, 'leave_cancel'::text, 'leave_cancel_confirm'::text]));

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261224100000_add_overtime_requests';
