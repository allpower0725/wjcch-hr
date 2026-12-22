-- Compensating script for 20261222230000_add_attention_items.
-- Run as the database owner in one transaction (psql -1), after the web version without 待處理事項 is deployed. It puts
-- back hr.home_attention_counts as 20261222200000 left it and hr.admin_identity_switch_request without
-- homeAttentionItems, and removes the two new functions and the journal row. The migration wrote no other rows.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $restore$
DECLARE
  source text := pg_get_functiondef('hr.admin_identity_switch_request(bytea,bytea,jsonb,integer,boolean)'::regprocedure);
  branch constant text := $branch$  IF operation='homeAttentionItems' THEN
    IF coalesce(p_request->>'card','') NOT IN ('corrections','leave','roster') THEN
      RETURN hr.roster_approval_error(400,'找不到這項功能的待處理事項。');
    END IF;
    RETURN jsonb_build_object('items',coalesce(hr.home_attention_items(current_switch.target_employee_id,NULL,
      p_due_day,p_request->>'card')->(p_request->>'card'),'[]'::jsonb));
  END IF;
$branch$;
BEGIN
  IF strpos(source, branch) = 0 THEN
    RAISE EXCEPTION 'hr.admin_identity_switch_request has changed since 20261222230000; restore it by hand';
  END IF;
  EXECUTE replace(source, branch, '');
END;
$restore$;

CREATE OR REPLACE FUNCTION hr.home_attention_counts(p_personal integer, p_own integer, p_due_day integer)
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
  result jsonb := '{}'::jsonb;
BEGIN
  IF p_personal IS NOT NULL THEN
    result := result || jsonb_strip_nulls(jsonb_build_object(
      'corrections', (
        SELECT count(DISTINCT d.work_date) FROM (
          SELECT s.work_date
          FROM hr.employee AS e
          CROSS JOIN LATERAL hr.punch_correction_state(e.employee_id, last_month, next_month - 1) AS s
          WHERE e.employee_id = p_personal AND e.attendance_required
            AND EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = e.employee_id)
            AND EXISTS (SELECT 1 FROM unnest(s.apply) AS a(endpoint) WHERE s.day->'shift'->a.endpoint->>'state' = 'missing')
          UNION ALL
          SELECT c.work_date
          FROM hr.punch_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_personal AND c.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.punch_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.employee_id = c.employee_id AND l.work_date = c.work_date AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
        ) AS d),
      'leave', (
        SELECT count(DISTINCT a.case_id)
        FROM hr.approval_case_step AS s
        JOIN hr.approval_case AS a ON a.case_id = s.case_id
        WHERE s.employee_id = p_personal AND s.action = 'confirm' AND s.status = 'waiting' AND a.status = 'submitted'
      ) + (
        SELECT count(*)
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
            ELSE w.work_date >= today END),
      'roster', CASE WHEN p_due_day BETWEEN 1 AND 31 THEN (
        SELECT count(*)
        FROM hr.employee AS e
        CROSS JOIN (VALUES (this_month), (next_month)) AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members(e.department_id, p.month_start, true) AS m
        WHERE e.employee_id = p_personal AND m.employee_id = e.employee_id
          AND (m.status = 'returned' OR (p.month_start = next_month AND m.status = 'draft'
            AND statement_timestamp() >= hr.roster_approval_due(next_month, p_due_day) - interval '7 days'))
      ) END));
  END IF;

  IF p_own IS NOT NULL THEN
    result := result || jsonb_build_object(
      'profile', (
        SELECT count(*) FROM (
          SELECT DISTINCT ON (c.section) a.status, a.closed_at
          FROM hr.profile_change AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_own
          ORDER BY c.section, a.case_id DESC
        ) AS latest
        WHERE latest.status = 'returned' AND latest.closed_at >= returned_since),
      'calendar', (
        SELECT count(*) FROM hr.calendar_entry AS c
        WHERE c.deleted_at IS NULL AND c.updated_by_employee_id IS DISTINCT FROM p_own
          AND c.updated_at > coalesce((
            SELECT s.seen_at FROM hr.home_feature_seen AS s WHERE s.employee_id = p_own AND s.feature = 'calendar'
          ), went_live)));
    IF hr.has_system_admin_grant(p_own) THEN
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
  END IF;
  RETURN result;
END;
$function$;

DROP FUNCTION hr.my_attention_items(bytea, integer, text), hr.home_attention_items(integer, integer, integer, text);

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261222230000_add_attention_items';
