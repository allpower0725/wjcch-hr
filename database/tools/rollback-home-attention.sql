-- Compensating script for 20261218180000_add_home_attention_counts.
-- Run as the database owner in one transaction (psql -1), after the web version without the step-two 關注標籤 is
-- deployed. It puts back the identity switch as 20261216120000 left it, removes the two entry points, the counts, the
-- times people last opened 全院行事曆 and the journal row. Those times only decide the calendar label; export
-- hr.home_feature_seen first if they should be kept.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $restore$
DECLARE
  source text := pg_get_functiondef('hr.admin_identity_switch_request(bytea,bytea,jsonb,integer,boolean)'::regprocedure);
  branch constant text := E'  IF operation=''homeAttention'' THEN\n'
    || E'    RETURN hr.home_attention_counts(current_switch.target_employee_id,NULL,p_due_day);\n'
    || E'  END IF;\n';
BEGIN
  IF strpos(source, branch) = 0 THEN
    RAISE EXCEPTION 'hr.admin_identity_switch_request has changed since 20261218180000; restore it by hand';
  END IF;
  EXECUTE replace(source, branch, '');
END;
$restore$;

DROP FUNCTION hr.my_calendar_seen(bytea), hr.my_home_attention(bytea, integer, boolean),
  hr.home_attention_counts(integer, integer, integer);
DROP TABLE hr.home_feature_seen;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261218180000_add_home_attention_counts';
