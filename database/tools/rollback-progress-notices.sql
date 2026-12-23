-- Compensating script for 20261225100000_notify_applicants_of_progress.
-- Run as the database owner in one transaction (psql -1). It puts the six functions and the two constraints back, drops the
-- two new functions and removes the journal row. When the six cards were opened and the record of the emails that told of
-- progress are deleted, as the old constraints do not take them; the requests and their approvals are not touched. The
-- emails themselves stay in 發信紀錄, without those items.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.home_attention_items(p_personal integer, p_own integer, p_due_day integer, p_card text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  last_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '1 month')::date;
  next_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') + interval '1 month')::date;
  returned_since timestamptz := statement_timestamp() - interval '30 days';
  went_live constant timestamptz := TIMESTAMPTZ '2026-12-18 12:00:00+08';
  seen timestamptz;
  result jsonb := '{}'::jsonb;
BEGIN
  IF p_personal IS NOT NULL THEN
    -- One item a day, newest first: the ends with no punch, the correction returned for the day, or both.
    IF p_card IS NULL OR p_card = 'corrections' THEN
      result := result || jsonb_build_object('corrections', (
        WITH missing AS (
          SELECT s.work_date, s.day->'shift' AS shift, g.ends
          FROM hr.employee AS e
          CROSS JOIN LATERAL hr.punch_correction_state(e.employee_id, last_month, next_month - 1) AS s
          -- An end around a break is named by the break's number, as out1 and in1; the shift then says when the break is.
          CROSS JOIN LATERAL (
            SELECT jsonb_agg(a.endpoint ORDER BY a.n) AS ends FROM unnest(s.apply) WITH ORDINALITY AS a(endpoint, n)
            WHERE CASE WHEN a.endpoint IN ('in', 'out') THEN s.day->'shift'->a.endpoint->>'state' = 'missing'
              ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(s.day->'shift'->'breaks') AS b
                WHERE b->>'no' = right(a.endpoint, 1) AND b->rtrim(a.endpoint, '0123456789')->>'state' = 'missing') END
          ) AS g
          WHERE e.employee_id = p_personal AND e.attendance_required
            AND EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = e.employee_id)
            AND g.ends IS NOT NULL
        ), returned AS (
          SELECT DISTINCT ON (c.work_date) c.work_date, c.snapshot->'shift' AS shift, a.case_id
          FROM hr.punch_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_personal AND c.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.punch_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.employee_id = c.employee_id AND l.work_date = c.work_date AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
          ORDER BY c.work_date, a.case_id DESC
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object('date', work_date, 'shift', jsonb_strip_nulls(jsonb_build_object(
            'kind', x.shift->'kind', 'code', x.shift->'code', 'name', x.shift->'name',
            'breaks', (SELECT jsonb_agg(jsonb_build_object('no', b->'no', 'start', b->'start', 'end', b->'end')
              ORDER BY (b->>'no')::integer) FROM jsonb_array_elements(x.shift->'breaks') AS b))),
          'missing', coalesce(m.ends, '[]'::jsonb), 'caseId', r.case_id::text, 'reason', (
            SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = r.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY work_date DESC), '[]'::jsonb)
        FROM missing AS m FULL JOIN returned AS r USING (work_date)
        CROSS JOIN LATERAL (SELECT coalesce(m.shift, r.shift) AS shift) AS x));
      -- Among them by date, each approved overtime with an end without a punch, the correction returned for it, or both.
      result := result || jsonb_build_object('corrections', (
        WITH missing AS (
          SELECT r.case_id, g.ends
          FROM hr.overtime_results(p_personal, last_month, next_month - 1, NULL) AS r
          CROSS JOIN LATERAL (
            SELECT jsonb_agg(a.endpoint ORDER BY a.n) AS ends
            FROM jsonb_array_elements_text(r.result->'apply') WITH ORDINALITY AS a(endpoint, n)
            WHERE r.result->>(a.endpoint || 'At') IS NULL
          ) AS g
          WHERE r.result->>'state' = 'missing' AND g.ends IS NOT NULL
        ), returned AS (
          SELECT DISTINCT ON (c.overtime_case_id) c.overtime_case_id AS case_id, a.case_id AS correction_id
          FROM hr.overtime_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          JOIN hr.overtime_request AS o ON o.case_id = c.overtime_case_id
          WHERE c.employee_id = p_personal AND o.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.overtime_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.overtime_case_id = c.overtime_case_id AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
          ORDER BY c.overtime_case_id, a.case_id DESC
        )
        SELECT coalesce(jsonb_agg(i.item ORDER BY i.item->>'date' DESC, i.starts_at NULLS FIRST, i.n), '[]'::jsonb)
        FROM (
          SELECT c.item, NULL::timestamptz AS starts_at, c.n
          FROM jsonb_array_elements(result->'corrections') WITH ORDINALITY AS c(item, n)
          UNION ALL
          SELECT jsonb_build_object('date', o.work_date,
            'overtime', jsonb_build_object('startsAt', o.starts_at, 'endsAt', o.ends_at),
            'missing', coalesce(m.ends, '[]'::jsonb), 'caseId', r.correction_id::text, 'reason', (
              SELECT ev.reason FROM hr.approval_case_event AS ev
              WHERE ev.case_id = r.correction_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1)),
            o.starts_at, o.case_id
          FROM missing AS m FULL JOIN returned AS r USING (case_id)
          JOIN hr.overtime_request AS o USING (case_id)
        ) AS i));
    END IF;

    -- Overtime returned to them that can still be sent again and has not been asked for anew.
    IF p_card IS NULL OR p_card = 'overtime' THEN
      result := result || jsonb_build_object('overtime', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('caseId', a.case_id::text, 'startsAt', o.starts_at,
          'endsAt', o.ends_at, 'minutes', extract(epoch FROM o.ends_at - o.starts_at)::integer / 60,
          'compensation', o.compensation, 'reason', (
            SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = a.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY o.starts_at DESC, a.case_id DESC), '[]'::jsonb)
        FROM hr.overtime_request AS o
        JOIN hr.approval_case AS a ON a.case_id = o.case_id
        WHERE o.employee_id = p_personal AND a.status = 'returned' AND a.closed_at >= returned_since
          AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
          AND NOT EXISTS (
            SELECT 1 FROM hr.overtime_request AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
            WHERE l.employee_id = o.employee_id AND l.starts_at < o.ends_at AND l.ends_at > o.starts_at
              AND b.case_id > a.case_id AND b.status IN ('submitted', 'approved'))));
    END IF;

    -- What colleagues ask this person to agree to, then the requests returned to them that can still be sent again.
    IF p_card IS NULL OR p_card = 'leave' THEN
      result := result || jsonb_build_object('leave', (
        SELECT coalesce(jsonb_agg(i.item ORDER BY i.part, i.at, i.case_id), '[]'::jsonb) FROM (
          SELECT 1 AS part, a.submitted_at AS at, a.case_id,
            jsonb_build_object('kind', 'confirm', 'caseId', a.case_id::text) AS item
          FROM hr.approval_case AS a
          WHERE a.status = 'submitted' AND EXISTS (SELECT 1 FROM hr.approval_case_step AS s
            WHERE s.case_id = a.case_id AND s.employee_id = p_personal AND s.action = 'confirm' AND s.status = 'waiting')
          UNION ALL
          SELECT 2, a.closed_at, a.case_id,
            CASE a.case_type WHEN 'leave' THEN hr.leave_request_card(a.case_id)
              WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) ELSE hr.shift_swap_card(a.case_id) END
              - ARRAY['applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason', 'late']
              || jsonb_build_object('reason', (
                SELECT ev.reason FROM hr.approval_case_event AS ev
                WHERE ev.case_id = a.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          FROM hr.approval_case AS a
          LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
          LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
          LEFT JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
          WHERE a.employee_id = p_personal AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND CASE a.case_type
              WHEN 'leave' THEN CASE WHEN l.by_day THEN (l.starts_at AT TIME ZONE 'Asia/Taipei')::date ELSE coalesce(
                (SELECT min((x->>'date')::date) FROM jsonb_array_elements(l.shifts) AS x),
                (l.starts_at AT TIME ZONE 'Asia/Taipei')::date) END >= today - 7
              WHEN 'leave_cancel' THEN (x.before_ends_at AT TIME ZONE 'Asia/Taipei')::date >= today - 7 AND EXISTS (
                SELECT 1 FROM hr.approval_case AS o WHERE o.case_id = x.leave_case_id AND o.status = 'approved')
                AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS y JOIN hr.approval_case AS b ON b.case_id = y.case_id
                  WHERE y.leave_case_id = x.leave_case_id AND y.case_id > x.case_id AND b.status IN ('submitted', 'approved'))
              ELSE w.work_date >= today END
        ) AS i));
    END IF;

    -- Next month's roster not sent yet, from the 19th, and this or next month's once returned.
    IF p_card IS NULL OR p_card = 'roster' THEN
      result := result || jsonb_build_object('roster', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('month', to_char(p.month_start, 'YYYY-MM'),
          'unitId', e.department_id, 'employeeId', e.employee_id, 'status', m.status,
          'reason', CASE WHEN m.status = 'returned' THEN m.reason END)
          ORDER BY p.month_start), '[]'::jsonb)
        FROM hr.employee AS e
        CROSS JOIN (VALUES (this_month), (next_month)) AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members(e.department_id, p.month_start, true) AS m
        WHERE e.employee_id = p_personal AND m.employee_id = e.employee_id
          AND (m.status = 'returned' OR (p.month_start = next_month AND m.status = 'draft'
            AND today >= this_month + 18))));
    END IF;
  END IF;

  IF p_own IS NOT NULL THEN
    IF p_card IS NULL OR p_card = 'profile' THEN
      result := result || jsonb_build_object('profile', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('section', latest.section, 'caseId', latest.case_id::text,
          'reason', (SELECT ev.reason FROM hr.approval_case_event AS ev
            WHERE ev.case_id = latest.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1))
          ORDER BY array_position(ARRAY['contact', 'education', 'licenses'], latest.section::text)), '[]'::jsonb)
        FROM (
          SELECT DISTINCT ON (c.section) c.section, a.case_id, a.status, a.closed_at
          FROM hr.profile_change AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_own
          ORDER BY c.section, a.case_id DESC
        ) AS latest
        WHERE latest.status = 'returned' AND latest.closed_at >= returned_since));
    END IF;

    -- What others added or changed since this person last opened the calendar, by date.
    IF p_card IS NULL OR p_card = 'calendar' THEN
      SELECT s.seen_at INTO seen FROM hr.home_feature_seen AS s WHERE s.employee_id = p_own AND s.feature = 'calendar';
      seen := coalesce(seen, went_live);
      result := result || jsonb_build_object('calendar', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('entryId', c.entry_id::text, 'kind', c.kind, 'title', c.title,
          'startDate', c.start_date, 'endDate', c.end_date, 'change',
          CASE WHEN c.created_at > seen AND c.created_by_employee_id IS DISTINCT FROM p_own THEN 'added' ELSE 'changed' END)
          ORDER BY c.start_date, c.entry_id), '[]'::jsonb)
        FROM hr.calendar_entry AS c
        WHERE c.deleted_at IS NULL AND c.updated_by_employee_id IS DISTINCT FROM p_own AND c.updated_at > seen));
    END IF;
  END IF;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION hr.home_attention_counts(p_personal integer, p_own integer, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  result jsonb;
BEGIN
  SELECT coalesce(jsonb_object_agg(i.card, jsonb_array_length(i.items)), '{}'::jsonb) INTO result
  FROM jsonb_each(hr.home_attention_items(p_personal, p_own, p_due_day, NULL)) AS i(card, items);
  IF p_own IS NOT NULL AND hr.has_system_admin_grant(p_own) THEN
    result := result || jsonb_build_object(
      'admin/punch-roster', (
        SELECT count(*) FROM jsonb_array_elements(hr.punch_roster_findings()->'findings') AS f
        WHERE f->>'level' = 'action'),
      'admin/email-log', (
        SELECT count(*) FROM hr.email_message AS m
        WHERE m.status = 'failed' AND m.created_at >= today::timestamp AT TIME ZONE 'Asia/Taipei'
      ) + (
        SELECT count(*) FROM (
          SELECT r.failure FROM hr.email_run AS r WHERE r.finished_at IS NOT NULL ORDER BY r.run_id DESC LIMIT 1
        ) AS latest
        WHERE latest.failure IS NOT NULL));
  END IF;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION hr.email_due_items()
 RETURNS TABLE(event_key text, recipient_id integer, kind text, case_id bigint, item jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH case_steps AS (
    -- A manager's step as 主管簽核 lists it, once no approval or confirmation waits before it; a confirmation as soon
    -- as the case is sent, all of them at once.
    SELECT a.case_id, a.employee_id AS applicant_id, a.department_id, a.submitted_at, s.position,
      s.employee_id AS recipient_id,
      CASE WHEN s.action = 'confirm' THEN CASE a.case_type WHEN 'leave' THEN 'leave_confirm'
          WHEN 'leave_cancel' THEN 'leave_cancel_confirm' ELSE 'swap_confirm' END
        ELSE a.case_type END AS kind
    FROM hr.approval_case AS a JOIN hr.approval_case_step AS s ON s.case_id = a.case_id
    WHERE a.status = 'submitted' AND s.status = 'waiting' AND s.employee_id IS NOT NULL
      AND CASE s.action
        WHEN 'confirm' THEN a.case_type IN ('leave', 'shift_swap', 'leave_cancel')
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
        WHEN 'leave_cancel' THEN '/approvals?type=leave&case=%s' WHEN 'overtime' THEN '/approvals?type=overtime&case=%s'
        WHEN 'overtime_correction' THEN '/approvals?type=corrections&case=%s' ELSE '/leave?case=%s' END, c.case_id) AS path,
      -- What the cards of 主管簽核 show, without who and when; a colleague covering a shift sees only those shifts.
      coalesce(CASE c.kind
        WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
        WHEN 'profile_change' THEN hr.profile_change_card(c.case_id)
        WHEN 'leave' THEN hr.leave_request_card(c.case_id)
        WHEN 'leave_cancel' THEN hr.leave_cancel_card(c.case_id)
        WHEN 'overtime' THEN hr.overtime_card(c.case_id)
        WHEN 'overtime_correction' THEN hr.overtime_correction_card(c.case_id)
        WHEN 'leave_cancel_confirm' THEN jsonb_build_object('shifts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('date', o.item->'date', 'day', hr.roster_day_label(o.item->'before'))
            ORDER BY o.item->>'date')
          FROM hr.leave_cancellation AS x CROSS JOIN jsonb_array_elements(x.covers) AS o(item)
          WHERE x.case_id = c.case_id AND (o.item->>'employeeId')::integer = c.recipient_id), '[]'::jsonb))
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
$function$;

CREATE OR REPLACE FUNCTION hr.email_dispatch_begin(p_login bytea, p_failure text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION hr.admin_email_log(p_login bytea, p_filter jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$;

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
  -- The emails that stay.
  kept_notifications bigint[];
  kept_messages bigint[];
  kept_runs bigint[];
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;

  IF p_expected IS NOT NULL THEN
    -- The same transaction locks coordinate roster editing, submission and approval, and the claiming of emails.
    PERFORM pg_advisory_xact_lock(8292, 1);
    PERFORM pg_advisory_xact_lock(8294, 0);
    LOCK TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
      hr.roster_member_submission, hr.roster_member_submission_event,
      hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
      hr.roster_approval_event, hr.roster_approval_dependency,
      hr.approval_case, hr.approval_case_step, hr.approval_case_event,
      hr.punch_correction, hr.punch_correction_break,
      hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
      hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening,
      hr.email_run, hr.email_message, hr.email_notification IN ACCESS EXCLUSIVE MODE;

    IF NOT EXISTS (SELECT 1 FROM hr.line_login_identity(p_login) AS i WHERE i.employee_id = operator_id)
      OR NOT hr.has_system_admin_grant(operator_id) THEN
      RETURN jsonb_build_object('status', 403, 'error', '登入身分或授權已變更，請重新登入。');
    END IF;
    -- After half an hour a message without a result counts as failed, as in hr.email_dispatch_begin.
    IF EXISTS (SELECT 1 FROM hr.email_message AS m
      WHERE m.status = 'sending' AND m.created_at >= statement_timestamp() - interval '30 minutes') THEN
      RETURN jsonb_build_object('status', 409, 'error', '通知信寄送中，請稍後再試。');
    END IF;
  END IF;

  SELECT coalesce(array_agg(n.notification_id), '{}'),
    coalesce(array_agg(DISTINCT n.message_id) FILTER (WHERE n.message_id IS NOT NULL), '{}')
  INTO kept_notifications, kept_messages
  FROM hr.email_notification AS n JOIN hr.approval_case AS a ON a.case_id = n.case_id
  WHERE n.kind = 'profile_change' AND a.case_type = 'profile_change' AND a.status = 'submitted';
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO kept_runs
  FROM hr.email_message AS m WHERE m.message_id = ANY(kept_messages);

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
    'email_run', (SELECT count(*) FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs)),
    'email_message', (SELECT count(*) FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages)),
    'email_notification', (SELECT count(*) FROM hr.email_notification AS n
      WHERE n.notification_id <> ALL(kept_notifications))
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
  PERFORM set_config('hr.employee_actor', '', true);

  TRUNCATE TABLE hr.roster_version, hr.roster_day, hr.roster_shift_segment,
    hr.roster_member_submission, hr.roster_member_submission_event,
    hr.roster_approval_case, hr.roster_approval_case_member, hr.roster_approval_step,
    hr.roster_approval_event, hr.roster_approval_dependency,
    hr.punch_correction, hr.punch_correction_break,
    hr.leave_request, hr.leave_substitute, hr.leave_cancellation, hr.shift_swap,
    hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening CONTINUE IDENTITY RESTRICT;

  DELETE FROM hr.approval_case_event AS e USING hr.approval_case AS a
  WHERE a.case_id = e.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case_step AS s USING hr.approval_case AS a
  WHERE a.case_id = s.case_id AND a.case_type <> 'profile_change';
  DELETE FROM hr.approval_case AS a WHERE a.case_type <> 'profile_change';

  DELETE FROM hr.email_notification AS n WHERE n.notification_id <> ALL(kept_notifications);
  DELETE FROM hr.email_message AS m WHERE m.message_id <> ALL(kept_messages);
  DELETE FROM hr.email_run AS r WHERE r.run_id <> ALL(kept_runs);

  RETURN jsonb_build_object('counts', row_counts);
END;
$function$;

DROP FUNCTION hr.my_attention_seen(bytea, text, timestamptz), hr.approval_updates(integer, timestamptz);

DELETE FROM hr.home_feature_seen WHERE feature <> 'calendar';
ALTER TABLE hr.home_feature_seen DROP CONSTRAINT home_feature_seen_feature_check,
  ADD CONSTRAINT home_feature_seen_feature_check CHECK (feature = 'calendar');
DELETE FROM hr.email_notification WHERE kind = 'progress';
ALTER TABLE hr.email_notification DROP CONSTRAINT email_notification_kind_check,
  ADD CONSTRAINT email_notification_kind_check CHECK (kind IN ('punch_correction', 'leave', 'shift_swap', 'profile_change', 'roster_approve', 'roster_send',
    'leave_confirm', 'swap_confirm', 'leave_cancel', 'leave_cancel_confirm', 'overtime', 'overtime_correction'));

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261225100000_notify_applicants_of_progress';
