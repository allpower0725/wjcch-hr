SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- LINE notifications: right after a request is sent or decided, the web server tells the next person, and the one who sent
-- it, in LINE. The hourly schedule sends what was missed or failed.
-- * What is waiting on whom comes from hr.email_due_items, as for the emails. The emails keep their own tables and
--   functions, unchanged, so neither one failing touches the other.
-- * Three new tables keep the checks, the messages and each person's items. No LINE id is stored in them.
-- * hr.line_dispatch_begin claims under one lock, one message a person; hr.line_dispatch_finish records what LINE did
--   with each; hr.line_test_recipient lets a system administrator send samples to themselves.
-- * hr.admin_initialize_roster clears the new tables as it does the emails', since they name the cases it deletes. Its
--   name, parameters and grants stay.

-- One check that found something or could not run: after an operation, or by the schedule.
CREATE TABLE hr.line_run (
  run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('action', 'schedule')),
  started_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  finished_at timestamptz,
  -- Items claimed; messages sent, failed, and to people who have not added the account as a friend or blocked it.
  found integer NOT NULL DEFAULT 0 CHECK (found >= 0),
  sent integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  unreachable integer NOT NULL DEFAULT 0 CHECK (unreachable >= 0),
  -- Why nothing could be sent, as when LINE refused the token or the month's messages are used up.
  failure text CHECK (char_length(failure) BETWEEN 1 AND 500),
  CHECK (finished_at >= started_at)
);
ALTER TABLE hr.line_run ENABLE ROW LEVEL SECURITY;

-- One LINE message to one person, holding every item claimed for them in the run.
CREATE TABLE hr.line_message (
  message_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES hr.line_run(run_id),
  recipient_id integer NOT NULL REFERENCES hr.employee(employee_id),
  -- What the phone's notification says.
  headline text CHECK (char_length(headline) <= 1500),
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed', 'unreachable')),
  error text CHECK (char_length(error) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  sent_at timestamptz,
  -- LINE's X-Line-Request-Id.
  request_id text CHECK (char_length(request_id) <= 200),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CHECK (status IN ('failed', 'unreachable') OR error IS NULL)
);
CREATE INDEX ix_line_message_created ON hr.line_message(created_at DESC);
CREATE INDEX ix_line_message_status ON hr.line_message(status, created_at);
ALTER TABLE hr.line_message ENABLE ROW LEVEL SECURITY;

-- One item for one person, as it stood when it was claimed: queued for a message, sent, failed, or out of reach. Out of
-- reach without a message means no LINE account is bound; with one, LINE did not know the person as a friend.
CREATE TABLE hr.line_notification (
  notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 100),
  recipient_id integer NOT NULL REFERENCES hr.employee(employee_id),
  kind text NOT NULL CHECK (kind IN ('punch_correction', 'leave', 'shift_swap', 'profile_change', 'roster_approve', 'roster_send',
    'leave_confirm', 'swap_confirm', 'leave_cancel', 'leave_cancel_confirm', 'overtime', 'overtime_correction', 'progress')),
  -- The approval case, or the roster case for roster_approve; none for a unit roster to send.
  case_id bigint,
  item jsonb NOT NULL CHECK (jsonb_typeof(item) = 'object'),
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'failed', 'unreachable')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  message_id bigint REFERENCES hr.line_message(message_id),
  first_seen_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (event_key, recipient_id)
);
CREATE INDEX ix_line_notification_status ON hr.line_notification(status);
CREATE INDEX ix_line_notification_recipient ON hr.line_notification(recipient_id);
ALTER TABLE hr.line_notification ENABLE ROW LEVEL SECURITY;

-- Claims what is not yet told in LINE to the people of p_recipients (employee numbers; NULL for everyone). After an
-- operation ('action') only what is new goes out, and 班表待您送出 waits for the schedule, which merges a unit's rosters
-- and also tries again what failed or did not reach a friend. p_failure records a check that could not run at all.
CREATE FUNCTION hr.line_dispatch_begin(p_trigger text, p_recipients text[], p_failure text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_run bigint;
  v_failure text := left(nullif(btrim(p_failure), ''), 500);
  v_claimed bigint[];
BEGIN
  IF p_trigger IS NULL OR p_trigger NOT IN ('action', 'schedule') THEN
    RETURN jsonb_build_object('status', 400, 'error', '請檢查 LINE 通知的來源。');
  END IF;

  -- One run claims at a time; a second waits here and then finds the items already claimed.
  PERFORM pg_advisory_xact_lock(8294, 1);

  IF v_failure IS NOT NULL THEN
    -- The same reason is noted once an hour, not after every operation.
    SELECT r.run_id INTO v_run FROM (SELECT * FROM hr.line_run ORDER BY run_id DESC LIMIT 1) AS r
    WHERE r.failure = v_failure AND r.started_at > statement_timestamp() - interval '55 minutes';
    IF v_run IS NULL THEN
      INSERT INTO hr.line_run(trigger, finished_at, failure) VALUES (p_trigger, statement_timestamp(), v_failure)
      RETURNING run_id INTO v_run;
    END IF;
    RETURN jsonb_build_object('runId', v_run::text, 'found', 0, 'failure', v_failure, 'messages', '[]'::jsonb);
  END IF;

  -- A message still being sent after half an hour never got its result: it failed, and counts as an attempt.
  WITH stale AS (
    UPDATE hr.line_message SET status = 'failed', error = '傳送逾時，未收到結果'
    WHERE status = 'sending' AND created_at < statement_timestamp() - interval '30 minutes'
    RETURNING message_id
  )
  UPDATE hr.line_notification AS n SET status = 'failed', attempts = n.attempts + 1, updated_at = statement_timestamp()
  FROM stale WHERE n.message_id = stale.message_id AND n.status = 'queued';

  WITH due AS (
    SELECT d.event_key, d.recipient_id, d.kind, d.case_id, d.item, EXISTS (
      SELECT 1 FROM hr.employee_line_binding AS b WHERE b.employee_id = d.recipient_id AND b.revoked_at IS NULL) AS bound
    FROM hr.email_due_items() AS d JOIN hr.employee AS e ON e.employee_id = d.recipient_id
    WHERE e.employment_status IN ('active', 'on_leave')
      AND (p_recipients IS NULL OR e.employee_no = ANY(p_recipients))
      AND (p_trigger = 'schedule' OR d.kind <> 'roster_send')
  ), upserted AS (
    INSERT INTO hr.line_notification AS n (event_key, recipient_id, kind, case_id, item, status)
    SELECT d.event_key, d.recipient_id, d.kind, d.case_id, d.item, CASE WHEN d.bound THEN 'queued' ELSE 'unreachable' END
    FROM due AS d
    ON CONFLICT (event_key, recipient_id) DO UPDATE
      SET status = 'queued', item = EXCLUDED.item, updated_at = statement_timestamp()
      WHERE EXCLUDED.status = 'queued' AND (
        (n.status = 'unreachable' AND n.message_id IS NULL)
        OR (p_trigger = 'schedule' AND (
          (n.status = 'failed' AND n.attempts < 3)
          -- Whether someone became a friend is asked about four times a day.
          OR (n.status = 'unreachable' AND n.updated_at < statement_timestamp() - interval '5 hours 30 minutes'))))
    RETURNING n.notification_id, n.status
  )
  SELECT array_agg(u.notification_id) INTO v_claimed FROM upserted AS u WHERE u.status = 'queued';

  IF v_claimed IS NULL THEN
    RETURN jsonb_build_object('runId', NULL, 'found', 0, 'failure', NULL, 'messages', '[]'::jsonb);
  END IF;

  INSERT INTO hr.line_run(trigger, found) VALUES (p_trigger, cardinality(v_claimed)) RETURNING run_id INTO v_run;

  WITH created AS (
    INSERT INTO hr.line_message(run_id, recipient_id)
    SELECT DISTINCT v_run, n.recipient_id FROM hr.line_notification AS n WHERE n.notification_id = ANY(v_claimed)
    RETURNING message_id, recipient_id
  )
  UPDATE hr.line_notification AS n SET message_id = c.message_id
  FROM created AS c WHERE n.recipient_id = c.recipient_id AND n.notification_id = ANY(v_claimed);

  RETURN jsonb_build_object('runId', v_run::text, 'found', cardinality(v_claimed), 'failure', NULL, 'messages', (
    SELECT jsonb_agg(jsonb_build_object('messageId', m.message_id::text, 'to', b.line_user_id,
      'items', (SELECT jsonb_agg(n.item ORDER BY (n.item->>'submittedAt')::timestamptz NULLS LAST, n.notification_id)
        FROM hr.line_notification AS n WHERE n.message_id = m.message_id)) ORDER BY m.message_id)
    FROM hr.line_message AS m
      JOIN hr.employee_line_binding AS b ON b.employee_id = m.recipient_id AND b.revoked_at IS NULL
    WHERE m.run_id = v_run));
END;
$$;

-- What LINE did with each message of a run: [{messageId, outcome, headline, requestId, error}]. 'postponed' was never
-- sent for want of time or messages this month; it is tried again without counting as an attempt.
CREATE FUNCTION hr.line_dispatch_finish(p_run bigint, p_results jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  run hr.line_run%ROWTYPE;
BEGIN
  IF jsonb_typeof(p_results) IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_results) AS x
    WHERE jsonb_typeof(x) <> 'object' OR coalesce(x->>'messageId', '') !~ '^[0-9]{1,18}$'
      OR coalesce(x->>'outcome', '') NOT IN ('sent', 'failed', 'unreachable', 'postponed')
  ) THEN
    RETURN jsonb_build_object('status', 400, 'error', '請檢查傳送結果。');
  END IF;
  SELECT * INTO run FROM hr.line_run WHERE run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這次檢查。');
  END IF;

  WITH results AS (
    SELECT DISTINCT ON ((x->>'messageId')::bigint) (x->>'messageId')::bigint AS message_id, x->>'outcome' AS outcome,
      left(nullif(btrim(x->>'headline'), ''), 1500) AS headline, left(nullif(btrim(x->>'requestId'), ''), 200) AS request_id,
      coalesce(left(nullif(btrim(x->>'error'), ''), 500), '傳送失敗') AS error
    FROM jsonb_array_elements(p_results) AS x
  ), done AS (
    UPDATE hr.line_message AS m SET status = CASE r.outcome WHEN 'postponed' THEN 'failed' ELSE r.outcome END,
      sent_at = CASE WHEN r.outcome = 'sent' THEN statement_timestamp() END, headline = r.headline,
      request_id = r.request_id, error = CASE WHEN r.outcome <> 'sent' THEN r.error END
    FROM results AS r WHERE m.message_id = r.message_id AND m.run_id = p_run AND m.status = 'sending'
    RETURNING m.message_id, m.status, r.outcome
  )
  UPDATE hr.line_notification AS n SET status = d.status,
    attempts = n.attempts + CASE WHEN d.outcome = 'failed' THEN 1 ELSE 0 END, updated_at = statement_timestamp()
  FROM done AS d WHERE n.message_id = d.message_id AND n.status = 'queued';

  UPDATE hr.line_run AS r SET finished_at = coalesce(r.finished_at, greatest(statement_timestamp(), r.started_at)),
    (sent, failed, unreachable) = (SELECT count(*) FILTER (WHERE m.status = 'sent'), count(*) FILTER (WHERE m.status = 'failed'),
      count(*) FILTER (WHERE m.status = 'unreachable') FROM hr.line_message AS m WHERE m.run_id = p_run)
  WHERE r.run_id = p_run
  RETURNING * INTO run;

  RETURN jsonb_build_object('runId', run.run_id::text, 'found', run.found, 'sent', run.sent, 'failed', run.failed,
    'unreachable', run.unreachable, 'failure', run.failure);
END;
$$;

-- The signed-in system administrator's own LINE id, for the samples sent from 發信紀錄.
CREATE FUNCTION hr.line_test_recipient(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  line_user text;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;
  SELECT b.line_user_id INTO line_user FROM hr.employee_line_binding AS b
  WHERE b.employee_id = operator_id AND b.revoked_at IS NULL;
  IF line_user IS NULL THEN
    RETURN jsonb_build_object('status', 409, 'error', '您尚未綁定 LINE。');
  END IF;
  RETURN jsonb_build_object('to', line_user);
END;
$$;

CREATE OR REPLACE FUNCTION hr.admin_initialize_roster(p_login bytea, p_expected jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET lock_timeout TO '3s'
AS $function$
DECLARE
  operator_id integer;
  row_counts jsonb;
  -- The emails and LINE messages that stay.
  kept_notifications bigint[];
  kept_messages bigint[];
  kept_runs bigint[];
  kept_line_notifications bigint[];
  kept_line_messages bigint[];
  kept_line_runs bigint[];
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;

  IF p_expected IS NOT NULL THEN
    -- The same transaction locks coordinate roster editing, submission and approval, and the claiming of emails and LINE messages.
    PERFORM pg_advisory_xact_lock(8292, 1);
    PERFORM pg_advisory_xact_lock(8294, 0);
    PERFORM pg_advisory_xact_lock(8294, 1);
    LOCK TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
      hr.roster_member_submission, hr.roster_member_submission_event,
      hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
      hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan, hr.roster_auto_run,
      hr.approval_case, hr.approval_case_step, hr.approval_case_event,
      hr.punch_correction, hr.punch_correction_break,
      hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
      hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening, hr.comp_leave_opening,
      hr.email_run, hr.email_message, hr.email_notification,
      hr.line_run, hr.line_message, hr.line_notification IN ACCESS EXCLUSIVE MODE;

    IF NOT EXISTS (SELECT 1 FROM hr.line_login_identity(p_login) AS i WHERE i.employee_id = operator_id)
      OR NOT hr.has_system_admin_grant(operator_id) THEN
      RETURN jsonb_build_object('status', 403, 'error', '登入身分或授權已變更，請重新登入。');
    END IF;
    -- After half an hour a message without a result counts as failed, as in hr.email_dispatch_begin and hr.line_dispatch_begin.
    IF EXISTS (SELECT 1 FROM hr.email_message AS m
      WHERE m.status = 'sending' AND m.created_at >= statement_timestamp() - interval '30 minutes') THEN
      RETURN jsonb_build_object('status', 409, 'error', '通知信寄送中，請稍後再試。');
    END IF;
    IF EXISTS (SELECT 1 FROM hr.line_message AS m
      WHERE m.status = 'sending' AND m.created_at >= statement_timestamp() - interval '30 minutes') THEN
      RETURN jsonb_build_object('status', 409, 'error', 'LINE 通知傳送中，請稍後再試。');
    END IF;
  END IF;

  SELECT coalesce(array_agg(n.notification_id), '{}'),
    coalesce(array_agg(DISTINCT n.message_id) FILTER (WHERE n.message_id IS NOT NULL), '{}')
  INTO kept_notifications, kept_messages
  FROM hr.email_notification AS n JOIN hr.approval_case AS a ON a.case_id = n.case_id
  WHERE a.case_type = 'profile_change' AND CASE n.kind WHEN 'profile_change' THEN a.status = 'submitted'
    -- News of a 個人資料 request recent enough to be sent again.
    WHEN 'progress' THEN n.item->'details'->>'of' = 'profile_change'
      AND (n.item->'details'->>'at')::timestamptz > statement_timestamp() - interval '3 days'
    ELSE false END;
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO kept_runs
  FROM hr.email_message AS m WHERE m.message_id = ANY(kept_messages);
  SELECT coalesce(array_agg(n.notification_id), '{}'),
    coalesce(array_agg(DISTINCT n.message_id) FILTER (WHERE n.message_id IS NOT NULL), '{}')
  INTO kept_line_notifications, kept_line_messages
  FROM hr.line_notification AS n JOIN hr.approval_case AS a ON a.case_id = n.case_id
  WHERE a.case_type = 'profile_change' AND CASE n.kind WHEN 'profile_change' THEN a.status = 'submitted'
    -- News of a 個人資料 request recent enough to be sent again.
    WHEN 'progress' THEN n.item->'details'->>'of' = 'profile_change'
      AND (n.item->'details'->>'at')::timestamptz > statement_timestamp() - interval '3 days'
    ELSE false END;
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO kept_line_runs
  FROM hr.line_message AS m WHERE m.message_id = ANY(kept_line_messages);

  SELECT jsonb_build_object(
    'roster_version', (SELECT count(*) FROM hr.roster_version),
    'roster_day', (SELECT count(*) FROM hr.roster_day),
    'roster_shift_segment', (SELECT count(*) FROM hr.roster_shift_segment),
    'roster_member_submission', (SELECT count(*) FROM hr.roster_member_submission),
    'roster_member_submission_event', (SELECT count(*) FROM hr.roster_member_submission_event),
    'roster_approval_case', (SELECT count(*) FROM hr.roster_approval_case),
    'roster_approval_case_member', (SELECT count(*) FROM hr.roster_approval_case_member),
    'roster_approval_step', (SELECT count(*) FROM hr.roster_approval_step),
    'roster_approval_event', (SELECT count(*) FROM hr.roster_approval_event),
    'roster_approval_dependency', (SELECT count(*) FROM hr.roster_approval_dependency),
    'roster_unit_plan', (SELECT count(*) FROM hr.roster_unit_plan),
    'roster_auto_run', (SELECT count(*) FROM hr.roster_auto_run),
    'punch_correction', (SELECT count(*) FROM hr.punch_correction),
    'punch_correction_break', (SELECT count(*) FROM hr.punch_correction_break),
    'leave_request', (SELECT count(*) FROM hr.leave_request),
    'leave_substitute', (SELECT count(*) FROM hr.leave_substitute),
    'leave_cancellation', (SELECT count(*) FROM hr.leave_cancellation),
    'shift_swap', (SELECT count(*) FROM hr.shift_swap),
    'overtime_request', (SELECT count(*) FROM hr.overtime_request),
    'overtime_correction', (SELECT count(*) FROM hr.overtime_correction),
    'approval_case', (SELECT count(*) FROM hr.approval_case AS a WHERE a.case_type <> 'profile_change'),
    'approval_case_step', (SELECT count(*) FROM hr.approval_case_step AS s
      JOIN hr.approval_case AS a ON a.case_id = s.case_id WHERE a.case_type <> 'profile_change'),
    'approval_case_event', (SELECT count(*) FROM hr.approval_case_event AS e
      JOIN hr.approval_case AS a ON a.case_id = e.case_id WHERE a.case_type <> 'profile_change'),
    'annual_leave_opening', (SELECT count(*) FROM hr.annual_leave_opening),
    'comp_leave_opening', (SELECT count(*) FROM hr.comp_leave_opening),
    'email_run', (SELECT count(*) FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs)),
    'email_message', (SELECT count(*) FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages)),
    'email_notification', (SELECT count(*) FROM hr.email_notification AS n
      WHERE n.notification_id <> ALL(kept_notifications)),
    'line_run', (SELECT count(*) FROM hr.line_run AS r WHERE r.run_id <> ALL(kept_line_runs)),
    'line_message', (SELECT count(*) FROM hr.line_message AS m WHERE m.message_id <> ALL(kept_line_messages)),
    'line_notification', (SELECT count(*) FROM hr.line_notification AS n
      WHERE n.notification_id <> ALL(kept_line_notifications))
  ) INTO row_counts;

  IF p_expected IS NULL THEN
    RETURN jsonb_build_object('counts', row_counts);
  ELSIF p_expected IS DISTINCT FROM row_counts THEN
    RETURN jsonb_build_object('status', 409, 'error', '資料筆數已變更，請核對後重新確認。', 'counts', row_counts);
  END IF;

  PERFORM set_config('hr.employee_actor', operator_id::text, true);
  PERFORM hr.employee_change_add(o.employee_id, 'updated', jsonb_build_array(jsonb_build_object(
    'field', 'annualLeaveOpening', 'before', trim_scale(round(o.minutes / 60.0, 1))::text || ' 小時', 'after', NULL,
    'note', '資料初始化')))
  FROM hr.annual_leave_opening AS o;
  PERFORM hr.employee_change_add(o.employee_id, 'updated', jsonb_build_array(jsonb_build_object(
    'field', 'compLeaveOpening', 'before',
    coalesce(nullif(concat_ws(' ', nullif(o.minutes / 60, 0) || ' 小時', nullif(o.minutes % 60, 0) || ' 分'), ''), '0 小時')
      || CASE WHEN o.is_test THEN '（測試值）' ELSE '' END,
    'after', NULL, 'note', '資料初始化')))
  FROM hr.comp_leave_opening AS o;
  PERFORM set_config('hr.employee_actor', '', true);

  TRUNCATE TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
    hr.roster_member_submission, hr.roster_member_submission_event,
    hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
    hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan, hr.roster_auto_run,
    hr.punch_correction, hr.punch_correction_break,
    hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
    hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening, hr.comp_leave_opening CONTINUE IDENTITY RESTRICT;

  DELETE FROM hr.approval_case_event AS e USING hr.approval_case AS a
  WHERE a.case_id = e.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case_step AS s USING hr.approval_case AS a
  WHERE a.case_id = s.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case AS a WHERE a.case_type <> 'profile_change';

  DELETE FROM hr.email_notification AS n WHERE n.notification_id <> ALL(kept_notifications);
  DELETE FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages);
  DELETE FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs);
  DELETE FROM hr.line_notification AS n WHERE n.notification_id <> ALL(kept_line_notifications);
  DELETE FROM hr.line_message AS m WHERE m.message_id <> ALL(kept_line_messages);
  DELETE FROM hr.line_run AS r WHERE r.run_id <> ALL(kept_line_runs);

  RETURN jsonb_build_object('counts', row_counts);
END;
$function$
;

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.line_run', 'TABLE hr.line_message', 'TABLE hr.line_notification', 'SEQUENCE hr.line_run_run_id_seq',
    'SEQUENCE hr.line_message_message_id_seq', 'SEQUENCE hr.line_notification_notification_id_seq',
    'FUNCTION hr.line_dispatch_begin(text, text[], text)', 'FUNCTION hr.line_dispatch_finish(bigint, jsonb)',
    'FUNCTION hr.line_test_recipient(bytea)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.line_dispatch_begin(text, text[], text), hr.line_dispatch_finish(bigint, jsonb),
      hr.line_test_recipient(bytea) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
