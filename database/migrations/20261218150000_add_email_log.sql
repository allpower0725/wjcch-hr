SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Gmail 發信通知, step two: 發信紀錄 for system administrators.
-- * hr.admin_email_log reads, for a system administrator by the actual sign-in (not the identity switched to), today's
--   counts, the latest 24 checks, a page of messages newest first with the items each holds, and the people with items
--   waiting but no email address. It only reads; 立即檢查 goes through hr.email_dispatch_begin, which already takes the
--   administrator's sign-in.
-- * No table, existing function, permission or row changes.

-- p_filter: {"part": "all" | "messages", "status": "all" | "sent" | "failed", "before": "<message id>" | null}.
-- "messages" returns only the page of messages, for 載入更多 and the status filter; "all" adds the rest, which works out
-- everything waiting across the hospital to list the people without an address.
CREATE FUNCTION hr.admin_email_log(p_login bytea, p_filter jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  v_part text := p_filter->>'part';
  v_status text := p_filter->>'status';
  v_before bigint;
  -- Today in Taipei, from midnight.
  v_today timestamptz := date_trunc('day', statement_timestamp() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei';
  v_messages jsonb;
  v_next text;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;
  IF jsonb_typeof(p_filter) IS DISTINCT FROM 'object' OR v_part IS NULL OR v_part NOT IN ('all', 'messages')
    OR v_status IS NULL OR v_status NOT IN ('all', 'sent', 'failed')
    OR coalesce(jsonb_typeof(p_filter->'before'), 'null') NOT IN ('null', 'string')
    OR coalesce(p_filter->>'before', '0') !~ '^[0-9]{1,18}$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '請重新選擇篩選條件。');
  END IF;
  v_before := (p_filter->>'before')::bigint;

  -- Fifty messages newest first, one more to know whether there are others. A message's items are the ones still linked
  -- to it: an item tried again moves to the later message, so an earlier failed message can be left with none.
  WITH page AS (
    SELECT m.message_id, m.run_id, m.recipient_id, m.address, m.subject, m.status, m.error, m.created_at, m.sent_at
    FROM hr.email_message AS m
    WHERE (v_status = 'all' OR m.status = v_status) AND (v_before IS NULL OR m.message_id < v_before)
    ORDER BY m.message_id DESC LIMIT 51
  ), shown AS (
    SELECT * FROM page ORDER BY message_id DESC LIMIT 50
  ), linked AS (
    SELECT n.message_id, max(n.attempts) AS attempts,
      jsonb_agg(n.item ORDER BY (n.item->>'submittedAt')::timestamptz NULLS LAST, n.notification_id) AS items
    FROM hr.email_notification AS n WHERE n.message_id IN (SELECT s.message_id FROM shown AS s)
    GROUP BY n.message_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('messageId', s.message_id::text, 'runId', s.run_id::text,
      'status', s.status, 'createdAt', s.created_at, 'sentAt', s.sent_at, 'address', s.address, 'subject', s.subject,
      'error', s.error, 'attempts', l.attempts, 'items', coalesce(l.items, '[]'::jsonb),
      'recipient', jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
        'unit', d.name))
      ORDER BY s.message_id DESC), '[]'::jsonb),
    CASE WHEN (SELECT count(*) FROM page) > 50 THEN min(s.message_id)::text END
  INTO v_messages, v_next
  FROM shown AS s
  JOIN hr.employee AS e ON e.employee_id = s.recipient_id
  LEFT JOIN hr.department AS d ON d.department_id = e.department_id
  LEFT JOIN linked AS l ON l.message_id = s.message_id;

  IF v_part = 'messages' THEN
    RETURN jsonb_build_object('messages', v_messages, 'nextCursor', v_next);
  END IF;

  RETURN jsonb_build_object(
    'checkedAt', statement_timestamp(),
    'today', jsonb_build_object(
      'sent', (SELECT count(*) FROM hr.email_message AS m WHERE m.status = 'sent' AND m.sent_at >= v_today),
      'failed', (SELECT count(*) FROM hr.email_message AS m WHERE m.status = 'failed' AND m.created_at >= v_today)),
    'runs', coalesce((
      SELECT jsonb_agg(jsonb_build_object('runId', r.run_id::text, 'trigger', r.trigger,
          'operator', CASE WHEN o.employee_id IS NOT NULL
            THEN jsonb_build_object('employeeNo', o.employee_no, 'name', o.name) END,
          'startedAt', r.started_at, 'finishedAt', r.finished_at, 'found', r.found, 'sent', r.sent, 'failed', r.failed,
          'noEmail', r.no_email, 'failure', r.failure)
        ORDER BY r.run_id DESC)
      FROM (SELECT * FROM hr.email_run ORDER BY run_id DESC LIMIT 24) AS r
      LEFT JOIN hr.employee AS o ON o.employee_id = r.triggered_by), '[]'::jsonb),
    'messages', v_messages,
    'nextCursor', v_next,
    -- Everyone the next check would pass over for want of an address, as the check itself decides it.
    'missing', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', w.employee_id, 'employeeNo', w.employee_no, 'name', w.name,
          'unit', w.unit, 'items', w.items)
        ORDER BY w.sort_order NULLS LAST, w.department_id, w.employee_no)
      FROM (
        SELECT e.employee_id, e.employee_no, e.name, d.department_id, d.name AS unit, d.sort_order, count(*) AS items
        FROM hr.email_due_items() AS i
        JOIN hr.employee AS e ON e.employee_id = i.recipient_id
        LEFT JOIN hr.department AS d ON d.department_id = e.department_id
        WHERE e.employment_status IN ('active', 'on_leave') AND nullif(btrim(e.email), '') IS NULL
        GROUP BY e.employee_id, d.department_id
      ) AS w), '[]'::jsonb));
END;
$$;

-- Only the web server may call it, and only it is granted.
DO $permissions$
DECLARE
  principal name;
BEGIN
  REVOKE ALL ON FUNCTION hr.admin_email_log(bytea, jsonb) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.admin_email_log(bytea, jsonb) FROM %I', principal);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.admin_email_log(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
