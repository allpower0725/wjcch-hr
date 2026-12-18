SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Gmail 發信通知, step one: every hour the web server finds what is waiting on someone and emails each person once.
-- * hr.email_due_items works out, from the approval cases and the rosters as they stand, each item waiting on one
--   person: a manager's step on a 補打卡, 請假, 調班 or 個人資料 case once nothing waits before it (as 主管簽核 lists it),
--   a colleague's confirmation of a 代班 or 調班, a roster case at a manager's step and a unit roster ready to send.
--   Steps whose approver is no longer assigned, and cases blocked for want of a hospital approver, are left out.
-- * hr.email_dispatch_begin claims, under one lock, the items not yet emailed to people with an address, one message
--   per person; hr.email_dispatch_finish records what Gmail did with each message. An item is emailed to a person once:
--   a failed message is tried again at the next runs, three times at most, and only while the item still waits.
-- * Three new tables keep the runs, the messages and each person's items. No existing table, function, permission or
--   row changes.

-- One check: run by the schedule, or by a system administrator from 發信紀錄.
CREATE TABLE hr.email_run (
  run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  triggered_by integer REFERENCES hr.employee(employee_id),
  started_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  finished_at timestamptz,
  -- Items claimed for this run, messages sent and failed, and items waiting on people without an address.
  found integer NOT NULL DEFAULT 0 CHECK (found >= 0),
  sent integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  no_email integer NOT NULL DEFAULT 0 CHECK (no_email >= 0),
  -- Why the whole run failed, as when Gmail refused the sign-in.
  failure text CHECK (char_length(failure) BETWEEN 1 AND 500),
  CHECK ((trigger = 'manual') = (triggered_by IS NOT NULL)),
  CHECK (finished_at >= started_at)
);
ALTER TABLE hr.email_run ENABLE ROW LEVEL SECURITY;

-- One email to one person, holding every item claimed for them in the run.
CREATE TABLE hr.email_message (
  message_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES hr.email_run(run_id),
  recipient_id integer NOT NULL REFERENCES hr.employee(employee_id),
  address varchar(100) NOT NULL CHECK (address <> ''),
  subject text CHECK (char_length(subject) <= 200),
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  error text CHECK (char_length(error) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  sent_at timestamptz,
  -- The message id Gmail answered with.
  provider_id text CHECK (char_length(provider_id) <= 200),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CHECK (status = 'failed' OR error IS NULL)
);
CREATE INDEX ix_email_message_created ON hr.email_message(created_at DESC);
CREATE INDEX ix_email_message_status ON hr.email_message(status, created_at);
ALTER TABLE hr.email_message ENABLE ROW LEVEL SECURITY;

-- One item waiting on one person, as it stood when it was found: queued for a message, sent, failed, or waiting for
-- the person to leave an address.
CREATE TABLE hr.email_notification (
  notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 100),
  recipient_id integer NOT NULL REFERENCES hr.employee(employee_id),
  kind text NOT NULL CHECK (kind IN ('punch_correction', 'leave', 'shift_swap', 'profile_change', 'roster_approve',
    'roster_send', 'leave_confirm', 'swap_confirm')),
  -- The approval case, or the roster case for roster_approve; none for a unit roster to send.
  case_id bigint,
  item jsonb NOT NULL CHECK (jsonb_typeof(item) = 'object'),
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'failed', 'no_email')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  message_id bigint REFERENCES hr.email_message(message_id),
  first_seen_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (event_key, recipient_id)
);
CREATE INDEX ix_email_notification_status ON hr.email_notification(status);
CREATE INDEX ix_email_notification_recipient ON hr.email_notification(recipient_id);
ALTER TABLE hr.email_notification ENABLE ROW LEVEL SECURITY;

-- Everything waiting on someone right now, one row per item and person. event_key names the step, so an item that
-- moves to the next step is a new one: case:<case>:<position> for an approval case, roster_case:<case>:<position> for a
-- roster case and roster_submission:<submission> for a member's roster waiting to be sent with the unit's.
CREATE FUNCTION hr.email_due_items()
RETURNS TABLE(event_key text, recipient_id integer, kind text, case_id bigint, item jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH case_steps AS (
    -- A manager's step as 主管簽核 lists it, once no approval or confirmation waits before it; a confirmation as soon
    -- as the case is sent, all of them at once.
    SELECT a.case_id, a.employee_id AS applicant_id, a.department_id, a.submitted_at, s.position,
      s.employee_id AS recipient_id,
      CASE WHEN s.action = 'confirm' THEN CASE a.case_type WHEN 'leave' THEN 'leave_confirm' ELSE 'swap_confirm' END
        ELSE a.case_type END AS kind
    FROM hr.approval_case AS a JOIN hr.approval_case_step AS s ON s.case_id = a.case_id
    WHERE a.status = 'submitted' AND s.status = 'waiting' AND s.employee_id IS NOT NULL
      AND CASE s.action
        WHEN 'confirm' THEN a.case_type IN ('leave', 'shift_swap')
        WHEN 'approve' THEN a.block_reason IS NULL AND NOT EXISTS (
            SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action IN ('approve', 'confirm') AND e.status = 'waiting' AND e.position < s.position)
          AND hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
        ELSE false END
  ), case_items AS (
    SELECT format('case:%s:%s', c.case_id, c.position) AS event_key, c.recipient_id, c.kind, c.case_id,
      e.name AS applicant, d.name AS unit, c.submitted_at,
      format(CASE c.kind WHEN 'punch_correction' THEN '/approvals?type=corrections&case=%s'
        WHEN 'profile_change' THEN '/approvals?type=profile&case=%s'
        WHEN 'leave' THEN '/approvals?type=leave&case=%s' WHEN 'shift_swap' THEN '/approvals?type=leave&case=%s'
        ELSE '/leave?case=%s' END, c.case_id) AS path,
      -- What the cards of 主管簽核 show, without who and when; a colleague covering a shift sees only those shifts.
      coalesce(CASE c.kind
        WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
        WHEN 'profile_change' THEN hr.profile_change_card(c.case_id)
        WHEN 'leave' THEN hr.leave_request_card(c.case_id)
        WHEN 'leave_confirm' THEN jsonb_build_object('shifts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', x.work_date, 'day', hr.roster_day_label(x.after_day))
            ORDER BY x.work_date)
          FROM hr.leave_substitute AS x WHERE x.case_id = c.case_id AND x.employee_id = c.recipient_id), '[]'::jsonb))
        ELSE hr.shift_swap_card(c.case_id) END
        - ARRAY['kind', 'caseId', 'applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason'],
        '{}'::jsonb) AS details
    FROM case_steps AS c
    JOIN hr.employee AS e ON e.employee_id = c.applicant_id
    JOIN hr.department AS d ON d.department_id = c.department_id
  ), roster_approvers AS (
    SELECT DISTINCT s.employee_id FROM hr.roster_approval_step AS s
    JOIN hr.roster_approval_case AS a ON a.case_id = s.case_id JOIN hr.roster_version AS v ON v.version_id = a.version_id
    WHERE v.status = 'submitted' AND s.status = 'waiting' AND s.action = 'approve' AND s.employee_id IS NOT NULL
  ), roster_cases AS (
    -- A roster case at the actor's step, as 主管簽核 counts it: not one the actor is only told of.
    SELECT r.employee_id AS recipient_id, p.case_id FROM roster_approvers AS r
    CROSS JOIN LATERAL hr.roster_review_pending(r.employee_id, NULL) AS p
    WHERE NOT hr.roster_review_notice(r.employee_id, p.case_id)
  ), roster_case_items AS (
    SELECT format('roster_case:%s:%s', r.case_id, step.position) AS event_key, r.recipient_id,
      'roster_approve'::text AS kind, r.case_id, sender.name AS applicant, d.name AS unit, a.submitted_at,
      format('/approvals?month=%s&case=%s&from=inbox', to_char(v.month_start, 'YYYY-MM'), r.case_id) AS path,
      jsonb_build_object('month', to_char(v.month_start, 'YYYY-MM'), 'units', coalesce((
        SELECT jsonb_agg(u.name ORDER BY u.sort_order, u.department_id) FROM hr.roster_review_case_units(r.case_id) AS cu
        JOIN hr.department AS u ON u.department_id = cu.unit_id), '[]'::jsonb)) AS details
    FROM roster_cases AS r
    JOIN hr.roster_approval_case AS a ON a.case_id = r.case_id
    JOIN hr.roster_version AS v ON v.version_id = a.version_id
    JOIN hr.department AS d ON d.department_id = v.department_id
    LEFT JOIN hr.employee AS sender ON sender.employee_id = a.submitted_by
    CROSS JOIN LATERAL (
      SELECT min(s.position) AS position FROM hr.roster_approval_step AS s
      WHERE s.case_id = r.case_id AND s.status = 'waiting' AND s.action = 'approve'
    ) AS step
  ), roster_pairs AS (
    -- A unit has rosters to send only with members' rosters submitted and not yet in a case.
    SELECT DISTINCT s.department_id, s.month_start FROM hr.roster_member_submission AS s
    WHERE s.status = 'submitted' AND NOT hr.roster_member_is_aggregated(s.submission_id)
  ), roster_senders AS (
    SELECT DISTINCT m.employee_id FROM hr.approval_active_assignments() AS m
  ), roster_ready AS MATERIALIZED (
    -- As 主管簽核 calls a unit ready to send for the actor: active and staffed, the actor's to send, not covered by a
    -- case at the actor, with a batch, and ready. Worked out once per unit, month and actor, before the batch is listed.
    SELECT x.employee_id AS recipient_id, p.department_id, p.month_start
    FROM roster_pairs AS p JOIN hr.department AS d ON d.department_id = p.department_id CROSS JOIN roster_senders AS x
    WHERE CASE
      WHEN NOT d.is_active OR NOT EXISTS (
        SELECT 1 FROM hr.employee AS e WHERE e.department_id = d.department_id AND e.employment_status = 'active')
        THEN false
      WHEN NOT hr.roster_unit_can_submit(x.employee_id, p.department_id) THEN false
      WHEN EXISTS (
        SELECT 1 FROM hr.roster_review_pending(x.employee_id, p.month_start) AS rp
        CROSS JOIN LATERAL hr.roster_review_case_units(rp.case_id) AS cu WHERE cu.unit_id = p.department_id)
        THEN false
      WHEN NOT EXISTS (SELECT 1 FROM hr.roster_unit_batch(p.department_id, p.month_start)) THEN false
      ELSE hr.roster_unit_stage(x.employee_id, p.department_id, p.month_start)->>'status' = 'ready' END
  ), roster_send_items AS (
    SELECT format('roster_submission:%s', b.submission_id) AS event_key, r.recipient_id, 'roster_send'::text AS kind,
      NULL::bigint AS case_id, e.name AS applicant, d.name AS unit, s.submitted_at,
      format('/approvals?month=%s&unit=%s#review-stage-title', to_char(r.month_start, 'YYYY-MM'), r.department_id) AS path,
      jsonb_build_object('unitId', r.department_id, 'month', to_char(r.month_start, 'YYYY-MM'), 'member', e.name) AS details
    FROM roster_ready AS r
    CROSS JOIN LATERAL hr.roster_unit_batch(r.department_id, r.month_start) AS b
    JOIN hr.roster_member_submission AS s ON s.submission_id = b.submission_id
    JOIN hr.employee AS e ON e.employee_id = b.employee_id
    JOIN hr.department AS d ON d.department_id = r.department_id
  ), items AS (
    SELECT * FROM case_items
    UNION ALL SELECT * FROM roster_case_items
    UNION ALL SELECT * FROM roster_send_items
  )
  SELECT i.event_key, i.recipient_id, i.kind, i.case_id,
    jsonb_build_object('key', i.event_key, 'kind', i.kind, 'caseId', i.case_id::text, 'path', i.path,
      'applicant', i.applicant, 'unit', i.unit, 'submittedAt', i.submitted_at, 'details', i.details)
  FROM items AS i
$$;

-- Starts a run: claims every item waiting on a person with an address that was not emailed to them yet, or failed
-- fewer than three times, and makes one message per person. With p_failure (Gmail refused the sign-in) it only records
-- the failed run. p_login is the system administrator's sign-in for 立即檢查; the schedule passes none.
CREATE FUNCTION hr.email_dispatch_begin(p_login bytea, p_failure text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  v_run bigint;
  v_failure text := left(nullif(btrim(p_failure), ''), 500);
  v_claimed bigint[];
  v_no_email integer;
BEGIN
  IF p_login IS NOT NULL THEN
    SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
    IF operator_id IS NULL THEN
      RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
    END IF;
    IF NOT hr.has_system_admin_grant(operator_id) THEN
      RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
    END IF;
  END IF;

  IF v_failure IS NOT NULL THEN
    INSERT INTO hr.email_run(trigger, triggered_by, finished_at, failure)
    VALUES (CASE WHEN operator_id IS NULL THEN 'schedule' ELSE 'manual' END, operator_id, statement_timestamp(), v_failure)
    RETURNING run_id INTO v_run;
    RETURN jsonb_build_object('runId', v_run::text, 'found', 0, 'noEmail', 0, 'failure', v_failure,
      'messages', '[]'::jsonb);
  END IF;

  -- One run claims at a time; a second waits here and then finds the items already claimed.
  PERFORM pg_advisory_xact_lock(8294, 0);

  -- A message still being sent after half an hour never got its result: it failed, and counts as an attempt.
  WITH stale AS (
    UPDATE hr.email_message SET status = 'failed', error = '寄送逾時，未收到結果'
    WHERE status = 'sending' AND created_at < statement_timestamp() - interval '30 minutes'
    RETURNING message_id
  )
  UPDATE hr.email_notification AS n SET status = 'failed', attempts = n.attempts + 1, updated_at = statement_timestamp()
  FROM stale WHERE n.message_id = stale.message_id AND n.status = 'queued';

  INSERT INTO hr.email_run(trigger, triggered_by)
  VALUES (CASE WHEN operator_id IS NULL THEN 'schedule' ELSE 'manual' END, operator_id)
  RETURNING run_id INTO v_run;

  -- New items are queued for people with an address and wait for the others; an item waiting for an address is queued
  -- once there is one, and a failed item is queued again while attempts remain. Sent items, items out of attempts and
  -- items still being sent stay as they are.
  WITH due AS (
    SELECT d.event_key, d.recipient_id, d.kind, d.case_id, d.item, nullif(lower(btrim(e.email)), '') AS address
    FROM hr.email_due_items() AS d JOIN hr.employee AS e ON e.employee_id = d.recipient_id
    WHERE e.employment_status IN ('active', 'on_leave')
  ), upserted AS (
    INSERT INTO hr.email_notification AS n (event_key, recipient_id, kind, case_id, item, status)
    SELECT d.event_key, d.recipient_id, d.kind, d.case_id, d.item,
      CASE WHEN d.address IS NULL THEN 'no_email' ELSE 'queued' END
    FROM due AS d
    ON CONFLICT (event_key, recipient_id) DO UPDATE
      SET status = 'queued', item = EXCLUDED.item, updated_at = statement_timestamp()
      WHERE EXCLUDED.status = 'queued' AND (n.status = 'no_email' OR (n.status = 'failed' AND n.attempts < 3))
    RETURNING n.notification_id, n.status
  )
  SELECT (SELECT array_agg(u.notification_id) FROM upserted AS u WHERE u.status = 'queued'),
    (SELECT count(*) FROM due AS d WHERE d.address IS NULL)
  INTO v_claimed, v_no_email;

  WITH recipients AS (
    SELECT n.recipient_id, lower(btrim(e.email)) AS address
    FROM hr.email_notification AS n JOIN hr.employee AS e ON e.employee_id = n.recipient_id
    WHERE n.notification_id = ANY(v_claimed)
    GROUP BY n.recipient_id, e.email
  ), created AS (
    INSERT INTO hr.email_message(run_id, recipient_id, address)
    SELECT v_run, r.recipient_id, r.address FROM recipients AS r
    RETURNING message_id, recipient_id
  )
  UPDATE hr.email_notification AS n SET message_id = c.message_id, updated_at = statement_timestamp()
  FROM created AS c WHERE n.recipient_id = c.recipient_id AND n.notification_id = ANY(v_claimed);

  UPDATE hr.email_run SET found = coalesce(cardinality(v_claimed), 0), no_email = v_no_email WHERE run_id = v_run;

  RETURN jsonb_build_object('runId', v_run::text, 'found', coalesce(cardinality(v_claimed), 0), 'noEmail', v_no_email,
    'failure', NULL, 'messages', coalesce((
      SELECT jsonb_agg(jsonb_build_object('messageId', m.message_id::text, 'to', m.address, 'name', e.name,
        'items', (SELECT jsonb_agg(n.item ORDER BY (n.item->>'submittedAt')::timestamptz NULLS LAST, n.notification_id)
          FROM hr.email_notification AS n WHERE n.message_id = m.message_id))
        ORDER BY e.name, m.message_id)
      FROM hr.email_message AS m JOIN hr.employee AS e ON e.employee_id = m.recipient_id
      WHERE m.run_id = v_run), '[]'::jsonb));
END;
$$;

-- Records what Gmail did with each message of a run: [{messageId, ok, subject, providerId | error}]. Only messages of
-- the run still being sent change, so a second call changes nothing.
CREATE FUNCTION hr.email_dispatch_finish(p_run bigint, p_results jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  run hr.email_run%ROWTYPE;
BEGIN
  IF jsonb_typeof(p_results) IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_results) AS x
    WHERE jsonb_typeof(x) <> 'object' OR coalesce(x->>'messageId', '') !~ '^[0-9]{1,18}$'
      OR jsonb_typeof(x->'ok') IS DISTINCT FROM 'boolean'
  ) THEN
    RETURN jsonb_build_object('status', 400, 'error', '請檢查寄送結果。');
  END IF;
  SELECT * INTO run FROM hr.email_run WHERE run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這次檢查。');
  END IF;

  WITH results AS (
    SELECT DISTINCT ON ((x->>'messageId')::bigint) (x->>'messageId')::bigint AS message_id, (x->>'ok')::boolean AS ok,
      left(nullif(btrim(x->>'subject'), ''), 200) AS subject, left(nullif(btrim(x->>'providerId'), ''), 200) AS provider_id,
      coalesce(left(nullif(btrim(x->>'error'), ''), 500), '寄送失敗') AS error
    FROM jsonb_array_elements(p_results) AS x
  ), done AS (
    UPDATE hr.email_message AS m SET status = CASE WHEN r.ok THEN 'sent' ELSE 'failed' END,
      sent_at = CASE WHEN r.ok THEN statement_timestamp() END, subject = r.subject,
      provider_id = CASE WHEN r.ok THEN r.provider_id END, error = CASE WHEN NOT r.ok THEN r.error END
    FROM results AS r WHERE m.message_id = r.message_id AND m.run_id = p_run AND m.status = 'sending'
    RETURNING m.message_id, m.status
  )
  UPDATE hr.email_notification AS n SET status = d.status,
    attempts = n.attempts + CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END, updated_at = statement_timestamp()
  FROM done AS d WHERE n.message_id = d.message_id AND n.status = 'queued';

  UPDATE hr.email_run AS r SET finished_at = coalesce(r.finished_at, greatest(statement_timestamp(), r.started_at)),
    sent = (SELECT count(*) FROM hr.email_message AS m WHERE m.run_id = p_run AND m.status = 'sent'),
    failed = (SELECT count(*) FROM hr.email_message AS m WHERE m.run_id = p_run AND m.status = 'failed')
  WHERE r.run_id = p_run
  RETURNING * INTO run;

  RETURN jsonb_build_object('runId', run.run_id::text, 'found', run.found, 'sent', run.sent, 'failed', run.failed,
    'noEmail', run.no_email, 'failure', run.failure);
END;
$$;

-- The web server reaches the new tables only through begin and finish; nothing else is granted.
DO $permissions$
DECLARE
  principal name;
  routine text;
BEGIN
  FOREACH routine IN ARRAY ARRAY['hr.email_due_items()', 'hr.email_dispatch_begin(bytea, text)',
    'hr.email_dispatch_finish(bigint, jsonb)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', routine, principal);
    END LOOP;
  END LOOP;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON hr.email_run, hr.email_message, hr.email_notification FROM %I', principal);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.email_dispatch_begin(bytea, text), hr.email_dispatch_finish(bigint, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
