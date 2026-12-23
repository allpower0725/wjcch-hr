-- Takes away the made-up opening balances of 補休. Balances set by a person stay. Requests and rosters that used the
-- test hours stay as well and leave those people below 0, so withdraw or cancel them first.
-- Run as db_owner.
SET LOCAL ROLE hr;

DELETE FROM hr.comp_leave_opening WHERE is_test;

RESET ROLE;
