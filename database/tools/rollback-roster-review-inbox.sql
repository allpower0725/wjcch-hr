-- Compensating script for 20261218200000_list_roster_approvals_across_months.
-- Run as the database owner in one transaction (psql -1), after the web version that reads the 班表 tab by month is
-- deployed. It takes reviewInbox out of the request and the identity switch, closes returned cases to whoever returned
-- them again, restores hr.roster_review_month's earlier case record, removes hr.roster_review_inbox and the journal
-- row. No data changes.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $restore$
DECLARE
  target record;
  source text;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('hr.roster_approval_request(integer,jsonb,integer)',
      E'  IF operation=''reviewInbox'' THEN RETURN hr.roster_review_inbox(p_actor); END IF;\n', ''),
    ('hr.admin_identity_switch_request(bytea,bytea,jsonb,integer,boolean)',
      '''reviewCase'',''reviewInbox'') THEN', '''reviewCase'') THEN'),
    ('hr.roster_review_case_access(integer,bigint)',
      'AND s.status IN (''approved'',''returned'')', 'AND s.status=''approved'''),
    ('hr.roster_review_month(integer,integer,date,bigint)',
      'NULL::integer AS stage_id,NULL::bigint AS case_id INTO selected', 'NULL::integer AS stage_id INTO selected')
  ) AS t(signature, added, original) LOOP
    source := pg_get_functiondef(target.signature::regprocedure);
    IF strpos(source, target.added) = 0 THEN
      RAISE EXCEPTION '% has changed since 20261218200000; restore it by hand', target.signature;
    END IF;
    EXECUTE replace(source, target.added, target.original);
  END LOOP;
END;
$restore$;

DROP FUNCTION hr.roster_review_inbox(integer);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261218200000_list_roster_approvals_across_months';
