-- Opening balances of 補休 made up for trying the system out: 0 for about a quarter of the people, otherwise up to 40
-- hours in steps of 5 minutes. They are marked as test values (is_test), and a balance set already is left as it is.
-- Run as db_owner; remove-comp-leave-test-openings.sql takes them away before the real balances are entered.
SET LOCAL ROLE hr;

INSERT INTO hr.comp_leave_opening(employee_id, minutes, is_test, set_by)
SELECT person.employee_id, CASE WHEN random() < 0.25 THEN 0 ELSE (1 + floor(random() * 480))::integer * 5 END, true, admin.employee_id
FROM hr.employee person
CROSS JOIN (SELECT employee_id FROM hr.system_admin_grant WHERE revoked_at IS NULL ORDER BY granted_at, employee_id LIMIT 1) admin
WHERE person.employment_status IN ('active', 'on_leave')
ON CONFLICT (employee_id) DO NOTHING;

RESET ROLE;
