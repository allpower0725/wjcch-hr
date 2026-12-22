-- Compensating script for 20261222233000_remove_roster_due_date.
-- Run as the database owner in one transaction (psql -1), together with the web version that sends a due day; the later
-- one passes null, which these functions refuse. It puts back the nine functions and hr.roster_approval_due, and removes
-- the two defaults and the journal row. Rosters sent in between stay recorded as not late.
-- Roll back 20261223090000_plan_annual_leave_in_rosters first when it is applied.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION hr.roster_approval_due(p_month date, p_day integer) RETURNS timestamptz
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT ((date_trunc('month', p_month::timestamp-interval '1 day')::date
    + least(p_day,extract(day FROM p_month-1)::integer))::timestamp AT TIME ZONE 'Asia/Taipei')
$function$;

DO $permissions$
DECLARE
  principal text;
BEGIN
  REVOKE ALL ON FUNCTION hr.roster_approval_due(date, integer) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.roster_approval_due(date, integer) FROM %I', principal);
  END LOOP;
END;
$permissions$;

ALTER TABLE hr.roster_member_submission ALTER COLUMN is_late DROP DEFAULT;
ALTER TABLE hr.roster_approval_case ALTER COLUMN is_late DROP DEFAULT;

DO $edits$
DECLARE
  edit record;
  definition text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('hr.roster_member_submit(integer,integer,integer,date,integer,integer)',
     $q$p_revision IS NULL OR p_revision<0 THEN$q$,
     $q$p_revision IS NULL OR p_revision<0
    OR p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN$q$),
    ('hr.roster_member_submit(integer,integer,integer,date,integer,integer)',
     $q$submitted_by,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,days)$q$,
     $q$submitted_by,is_late,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),days)$q$),
    ('hr.roster_member_states(integer,integer,date,integer)', $q$AND extract(day FROM p_month)=1$q$,
     $q$AND extract(day FROM p_month)=1
      AND p_due_day BETWEEN 1 AND 31$q$),
    ('hr.roster_packet_submit(integer,integer,date,integer,text)',
     $q$initiator_role,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,blocked$q$,
     $q$initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked$q$),
    ('hr.roster_unit_submit(integer,integer,date,integer,text,text,boolean,text)',
     $q$initiator_role,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,blocked$q$,
     $q$initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked$q$),
    ('hr.roster_approval_submit(integer,integer,date,integer,integer)',
     $q$initiator_role,block_reason)
    VALUES (v.version_id,p_actor,p_actor,route.initiator_role,route.reason)$q$,
     $q$initiator_role,is_late,block_reason)
    VALUES (v.version_id,p_actor,p_actor,route.initiator_role,
      statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),route.reason)$q$),
    ('hr.roster_approval_state(integer,integer,date,integer)', $q$
  children jsonb;$q$, $q$
  children jsonb;
  due timestamptz;$q$),
    ('hr.roster_approval_state(integer,integer,date,integer)', $q$
  sent:=v.status IN$q$, $q$
  due:=hr.roster_approval_due(p_month,p_due_day);
  sent:=v.status IN$q$),
    ('hr.roster_approval_state(integer,integer,date,integer)', $q$'caseId',last_case.case_id::text,$q$,
     $q$'caseId',last_case.case_id::text,'late',CASE WHEN sent THEN last_case.is_late ELSE statement_timestamp()>=due END,
    'dueDate',to_char((due AT TIME ZONE 'Asia/Taipei')::date-1,'YYYY-MM-DD'),$q$),
    ('hr.roster_review_inbox(integer)', $q$min(s.submitted_at) AS since FROM$q$,
     $q$min(s.submitted_at) AS since,bool_or(s.is_late) AS late FROM$q$),
    ('hr.roster_review_inbox(integer)', $q$stage.body,batch.since$q$, $q$stage.body,batch.since,batch.late$q$),
    ('hr.roster_review_inbox(integer)', $q$'since',r.since)$q$, $q$'since',r.since,'late',coalesce(r.late,false))$q$),
    ('hr.roster_approval_card_before_packets(integer,bigint)', $q$'submittedBy',sender.name,$q$,
     $q$'submittedBy',sender.name,'late',a.is_late,$q$),
    ('hr.roster_approval_request(integer,jsonb,integer)',
     $q$RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;$q$,
     $q$RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN RETURN hr.roster_approval_error(503,'班表截止日設定有誤。'); END IF;$q$),
    ('hr.home_attention_items(integer,integer,integer,text)', $q$AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members$q$, $q$AS p(month_start)
        CROSS JOIN LATERAL (SELECT hr.roster_approval_due(p.month_start, p_due_day) AS at) AS due
        CROSS JOIN LATERAL hr.roster_packet_members$q$),
    ('hr.home_attention_items(integer,integer,integer,text)', $q$AND today >= this_month + 18$q$,
     $q$AND statement_timestamp() >= due.at - interval '7 days'$q$),
    ('hr.home_attention_items(integer,integer,integer,text)', $q$'reason', CASE WHEN m.status = 'returned' THEN m.reason END)$q$,
     $q$'reason', CASE WHEN m.status = 'returned' THEN m.reason END,
          'dueDate', (due.at AT TIME ZONE 'Asia/Taipei')::date - 1, 'late', statement_timestamp() >= due.at)$q$),
    ('hr.home_attention_items(integer,integer,integer,text)',
     $q$not sent yet, from the 19th, and this or next month's once returned.
    IF p_card IS NULL OR p_card = 'roster' THEN$q$,
     $q$not sent yet, from 7 days before it is due, and this or next month's once returned.
    IF (p_card IS NULL OR p_card = 'roster') AND p_due_day BETWEEN 1 AND 31 THEN$q$)
  ) AS e(target, old, new) LOOP
    definition := replace(pg_get_functiondef(edit.target::regprocedure), E'\r', '');
    IF length(definition) - length(replace(definition, edit.old, '')) <> length(edit.old) THEN
      RAISE EXCEPTION '% does not have this text exactly once: %', edit.target, edit.old;
    END IF;
    EXECUTE replace(definition, edit.old, edit.new);
  END LOOP;
END;
$edits$;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261222233000_remove_roster_due_date';
