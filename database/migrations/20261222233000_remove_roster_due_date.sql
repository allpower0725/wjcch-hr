SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 班表 no longer have a date to be sent by.
-- * Sending, 單位送出 and 簽核 neither work out nor return whether a roster is late, and a month's state has no due date.
--   Who may send and how a roster is approved do not change.
-- * 首頁's 班表編輯 label and 待處理事項 list next month's unsent roster from the 19th, the day the default setting gave.
-- * is_late stays on both tables for what was sent before; new rows take the default false. No row changes.
-- * p_due_day stays in the signatures, unused, so callers and grants keep working; the website passes null.

DO $edits$
DECLARE
  edit record;
  definition text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('hr.roster_member_submit(integer,integer,integer,date,integer,integer)',
     $q$p_revision IS NULL OR p_revision<0
    OR p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN$q$,
     $q$p_revision IS NULL OR p_revision<0 THEN$q$),
    ('hr.roster_member_submit(integer,integer,integer,date,integer,integer)',
     $q$submitted_by,is_late,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),days)$q$,
     $q$submitted_by,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,days)$q$),
    ('hr.roster_member_states(integer,integer,date,integer)', $q$
      AND p_due_day BETWEEN 1 AND 31$q$, ''),
    ('hr.roster_packet_submit(integer,integer,date,integer,text)',
     $q$initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked$q$,
     $q$initiator_role,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,blocked$q$),
    ('hr.roster_unit_submit(integer,integer,date,integer,text,text,boolean,text)',
     $q$initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked$q$,
     $q$initiator_role,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,blocked$q$),
    ('hr.roster_approval_submit(integer,integer,date,integer,integer)',
     $q$initiator_role,is_late,block_reason)
    VALUES (v.version_id,p_actor,p_actor,route.initiator_role,
      statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),route.reason)$q$,
     $q$initiator_role,block_reason)
    VALUES (v.version_id,p_actor,p_actor,route.initiator_role,route.reason)$q$),
    ('hr.roster_approval_state(integer,integer,date,integer)',
     $q$'late',CASE WHEN sent THEN last_case.is_late ELSE statement_timestamp()>=due END,
    'dueDate',to_char((due AT TIME ZONE 'Asia/Taipei')::date-1,'YYYY-MM-DD'),$q$, ''),
    ('hr.roster_approval_state(integer,integer,date,integer)', $q$
  due:=hr.roster_approval_due(p_month,p_due_day);$q$, ''),
    ('hr.roster_approval_state(integer,integer,date,integer)', $q$
  due timestamptz;$q$, ''),
    ('hr.roster_review_inbox(integer)', $q$'since',r.since,'late',coalesce(r.late,false))$q$, $q$'since',r.since)$q$),
    ('hr.roster_review_inbox(integer)', $q$stage.body,batch.since,batch.late$q$, $q$stage.body,batch.since$q$),
    ('hr.roster_review_inbox(integer)', $q$min(s.submitted_at) AS since,bool_or(s.is_late) AS late FROM$q$,
     $q$min(s.submitted_at) AS since FROM$q$),
    ('hr.roster_approval_card_before_packets(integer,bigint)', $q$'submittedBy',sender.name,'late',a.is_late,$q$,
     $q$'submittedBy',sender.name,$q$),
    ('hr.roster_approval_request(integer,jsonb,integer)', $q$
  IF p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN RETURN hr.roster_approval_error(503,'班表截止日設定有誤。'); END IF;$q$,
     ''),
    ('hr.home_attention_items(integer,integer,integer,text)',
     $q$not sent yet, from 7 days before it is due, and this or next month's once returned.
    IF (p_card IS NULL OR p_card = 'roster') AND p_due_day BETWEEN 1 AND 31 THEN$q$,
     $q$not sent yet, from the 19th, and this or next month's once returned.
    IF p_card IS NULL OR p_card = 'roster' THEN$q$),
    ('hr.home_attention_items(integer,integer,integer,text)', $q$THEN m.reason END,
          'dueDate', (due.at AT TIME ZONE 'Asia/Taipei')::date - 1, 'late', statement_timestamp() >= due.at)$q$,
     $q$THEN m.reason END)$q$),
    ('hr.home_attention_items(integer,integer,integer,text)',
     $q$AND statement_timestamp() >= due.at - interval '7 days'$q$, $q$AND today >= this_month + 18$q$),
    ('hr.home_attention_items(integer,integer,integer,text)', $q$
        CROSS JOIN LATERAL (SELECT hr.roster_approval_due(p.month_start, p_due_day) AS at) AS due$q$, '')
  ) AS e(target, old, new) LOOP
    definition := replace(pg_get_functiondef(edit.target::regprocedure), E'\r', '');
    -- Stops rather than guess when a definition is not the one these edits were written against.
    IF length(definition) - length(replace(definition, edit.old, '')) <> length(edit.old) THEN
      RAISE EXCEPTION '% does not have this text exactly once: %', edit.target, edit.old;
    END IF;
    EXECUTE replace(definition, edit.old, edit.new);
  END LOOP;
END;
$edits$;

ALTER TABLE hr.roster_member_submission ALTER COLUMN is_late SET DEFAULT false;
ALTER TABLE hr.roster_approval_case ALTER COLUMN is_late SET DEFAULT false;

DROP FUNCTION hr.roster_approval_due(date, integer);

RESET ROLE;
