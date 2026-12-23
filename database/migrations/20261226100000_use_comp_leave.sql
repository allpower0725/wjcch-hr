SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 補休 can be used: asked for as 請假, or planned in rosters as 補休假 at 8 hours a day.
-- * Table hr.comp_leave_opening holds what each person had left before, set in 員工資料維護.
-- * hr.comp_leave_balance adds the overtime taken as 補休 and says when it expires; hr.roster_planned_leave counts the days
--   planned in rosters for it and for 特休, whose results stay as they were; hr.employee_comp_leave_save sets the opening.
-- * New day off CL 補休假, and the 假別 compensatory, which cannot be a 長假.
-- * Eleven functions change, with their signatures and grants as they were. No existing row is written.

-- 補休 not yet taken when the system took over, one total a person. is_test marks the made-up hours used until HR has
-- collected the real ones; what HR sets clears it.
CREATE TABLE hr.comp_leave_opening (
  employee_id integer PRIMARY KEY REFERENCES hr.employee(employee_id),
  minutes integer NOT NULL CHECK (minutes >= 0 AND minutes % 5 = 0),
  is_test boolean NOT NULL DEFAULT false,
  set_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  set_by integer NOT NULL REFERENCES hr.employee(employee_id)
);
ALTER TABLE hr.comp_leave_opening ENABLE ROW LEVEL SECURITY;

ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_leave_type_check,
  ADD CONSTRAINT leave_request_leave_type_check CHECK (leave_type IN ('annual', 'sick', 'personal', 'official', 'funeral', 'marriage', 'prenatal', 'injury',
    'maternity', 'parental', 'compensatory'));
ALTER TABLE hr.leave_request DROP CONSTRAINT leave_request_by_day_check,
  ADD CONSTRAINT leave_request_by_day_check CHECK (NOT by_day OR (leave_type NOT IN ('annual', 'compensatory')
    AND (starts_at AT TIME ZONE 'Asia/Taipei')::time = '00:00' AND (ends_at AT TIME ZONE 'Asia/Taipei')::time = '00:00'
    AND ends_at AT TIME ZONE 'Asia/Taipei' <= (starts_at AT TIME ZONE 'Asia/Taipei') + interval '2 years'));

INSERT INTO hr.roster_shift_type(code, name, kind, sort_order) VALUES ('CL', '補休假', 'off', 86);

-- The days of one person's rosters planned as a leave of their own, 特休假 (AL) or 補休假 (CL): `charged` in force now,
-- `charged_before` in force at p_at, and `kept` set aside until the roster is in force. An approved 長假 takes its days out.
CREATE FUNCTION hr.roster_planned_leave(p_employee integer, p_code text, p_at timestamptz)
 RETURNS TABLE(charged bigint, charged_before bigint, kept bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH base AS (
    SELECT e.employee_id, p_at AS set_at, (now() AT TIME ZONE 'Asia/Taipei')::date AS today, e.department_id, k.shift_type_id
    FROM hr.employee AS e
    LEFT JOIN hr.roster_shift_type AS k ON k.department_id IS NULL AND k.kind = 'off' AND k.code = p_code
    WHERE e.employee_id = p_employee
  ), planned AS (
    -- Every day of the person's rosters planned as this leave, whatever became of the version it is in.
    SELECT b.set_at, b.today, b.department_id AS unit_id, d.employee_id, d.work_date, v.version_id, v.department_id,
      v.month_start, v.status, v.effective_at
    FROM base AS b
    JOIN hr.roster_day AS d ON d.employee_id = b.employee_id AND d.shift_type_id = b.shift_type_id
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
  ), charged AS (
    -- In force now, on the version that decides the day, and not within an approved 長假.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE p.status = 'effective' AND NOT EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p.employee_id AND d.work_date = p.work_date AND v.status = 'effective'
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = p.employee_id AND l.by_day AND a.status = 'approved'
        AND NOT isempty(hr.leave_taken(l, p.work_date))
    )
  ), charged_before AS (
    -- The same at p_at.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE p.effective_at <= p.set_at AND NOT EXISTS (
      SELECT 1 FROM hr.roster_version AS v
      WHERE v.department_id = p.department_id AND v.month_start = p.month_start AND v.effective_at <= p.set_at
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = p.employee_id AND d.work_date = p.work_date AND v.effective_at <= p.set_at
        AND (v.effective_at, v.version_id) > (p.effective_at, p.version_id)
    ) AND NOT EXISTS (
      -- 長假 as it was then: an end or a cancellation approved since had not shortened it yet.
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      LEFT JOIN LATERAL (
        SELECT x.before_ends_at FROM hr.leave_cancellation AS x JOIN hr.approval_case AS c ON c.case_id = x.case_id
        WHERE x.leave_case_id = l.case_id AND c.status = 'approved' AND c.closed_at > p.set_at
        ORDER BY x.case_id LIMIT 1
      ) AS cut ON true
      WHERE l.employee_id = p.employee_id AND l.by_day AND a.closed_at <= p.set_at
        AND (a.status = 'approved' OR (a.status = 'cancelled' AND cut.before_ends_at IS NOT NULL))
        AND p.work_date >= (l.starts_at AT TIME ZONE 'Asia/Taipei')::date
        AND p.work_date < (coalesce(cut.before_ends_at, l.ends_at) AT TIME ZONE 'Asia/Taipei')::date
    )
  ), kept AS (
    -- Set aside until the roster is in force: what is sent, and drafts from this month on in the person's own unit. A
    -- past month never sent holds nothing.
    SELECT DISTINCT p.work_date FROM planned AS p
    WHERE (p.status = 'submitted' OR (p.status = 'draft' AND (
        (p.department_id = p.unit_id AND p.month_start >= date_trunc('month', p.today)::date)
        OR EXISTS (SELECT 1 FROM hr.roster_member_submission AS s
          WHERE s.version_id = p.version_id AND s.employee_id = p.employee_id AND s.status = 'submitted'))))
      AND NOT EXISTS (
        SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
        WHERE v.department_id = p.department_id AND v.month_start = p.month_start AND v.status = 'effective'
          AND d.employee_id = p.employee_id)
      AND NOT EXISTS (SELECT 1 FROM charged AS c WHERE c.work_date = p.work_date)
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p.employee_id AND l.by_day AND a.status = 'approved'
          AND NOT isempty(hr.leave_taken(l, p.work_date)))
  )
  SELECT (SELECT count(*) FROM charged), (SELECT count(*) FROM charged_before), (SELECT count(*) FROM kept)
$function$
;

CREATE OR REPLACE FUNCTION hr.annual_leave_balance(p_employee integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH base AS (
    SELECT e.employee_id, e.hire_date, o.minutes AS opening, o.set_at,
      (now() AT TIME ZONE 'Asia/Taipei')::date AS today
    FROM hr.employee AS e
    LEFT JOIN hr.annual_leave_opening AS o ON o.employee_id = e.employee_id
    WHERE e.employee_id = p_employee
  ), rostered AS (
    -- 特休假 in force when the opening balance was set had been taken off it already.
    SELECT r.* FROM base AS b CROSS JOIN LATERAL hr.roster_planned_leave(b.employee_id, 'AL', b.set_at) AS r
  ), totals AS (
    SELECT b.*,
      (SELECT coalesce(sum(g.minutes), 0)
        FROM hr.annual_leave_grants(b.employee_id, (b.set_at AT TIME ZONE 'Asia/Taipei')::date, b.today) AS g)
        AS granted,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'approved'
          AND a.closed_at > b.set_at) + (SELECT r.charged * 480 FROM rostered AS r) AS used,
      (SELECT coalesce(sum(x.minutes), 0)
        FROM hr.leave_cancellation AS x JOIN hr.approval_case AS c ON c.case_id = x.case_id
        JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.closed_at <= b.set_at
          AND c.status = 'approved' AND c.closed_at > b.set_at) + (SELECT r.charged_before * 480 FROM rostered AS r) AS returned,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'submitted') AS pending,
      (SELECT r.kept * 480 FROM rostered AS r) AS planned,
      (SELECT jsonb_build_object('date', g.granted_on, 'minutes', g.minutes)
        FROM hr.annual_leave_grants(b.employee_id, b.today, (b.today + interval '2 years')::date) AS g
        ORDER BY g.granted_on LIMIT 1) AS next_grant
    FROM base AS b
  )
  SELECT jsonb_build_object(
    'set', t.opening IS NOT NULL,
    'openingMinutes', t.opening,
    'setAt', t.set_at,
    'balanceMinutes', t.opening + t.granted + t.returned - t.used,
    'pendingMinutes', t.pending,
    'plannedMinutes', t.planned,
    'availableMinutes', t.opening + t.granted + t.returned - t.used - t.pending - t.planned,
    'nextGrant', t.next_grant,
    'hireDate', t.hire_date)
  FROM totals AS t
$function$
;

-- 補休: the opening balance and the approved overtime taken as 補休, as far as its punches count, less approved 補休 and 補休假
-- in force. What is used comes off the opening balance first, which never expires, then off the oldest overtime. Overtime
-- expires 6 months on, or when the 特休 year it was worked in ends if that is earlier; expired hours can still be used.
CREATE FUNCTION hr.comp_leave_balance(p_employee integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH base AS (
    SELECT e.employee_id, e.hire_date, o.employee_id IS NOT NULL AS is_set, coalesce(o.minutes, 0) AS opening, o.is_test,
      o.set_at, (now() AT TIME ZONE 'Asia/Taipei')::date AS today
    FROM hr.employee AS e LEFT JOIN hr.comp_leave_opening AS o ON o.employee_id = e.employee_id
    WHERE e.employee_id = p_employee
  ), asked AS (
    SELECT min(o.work_date) AS first_day, max(o.work_date) AS last_day, array_agg(o.case_id) AS cases
    FROM hr.overtime_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
    WHERE o.employee_id = p_employee AND o.compensation = 'comp_leave' AND a.status = 'approved'
    HAVING count(*) > 0
  ), earned AS (
    SELECT r.work_date, r.case_id, (r.result->>'minutes')::integer AS minutes
    FROM asked AS k CROSS JOIN LATERAL hr.overtime_results(p_employee, k.first_day, k.last_day, NULL) AS r
    WHERE r.case_id = ANY(k.cases) AND (r.result->>'minutes')::integer > 0
  ), lot AS (
    SELECT n.minutes, sum(n.minutes) OVER (ORDER BY n.work_date, n.case_id) AS up_to,
      least((n.work_date + interval '6 months')::date, (
        SELECT min((b.hire_date + make_interval(years => y))::date) - 1
        FROM generate_series(extract(year FROM n.work_date)::integer - extract(year FROM b.hire_date)::integer,
          extract(year FROM n.work_date)::integer - extract(year FROM b.hire_date)::integer + 1) AS y
        WHERE (b.hire_date + make_interval(years => y))::date > n.work_date)) AS expires_on
    FROM earned AS n CROSS JOIN base AS b
  ), rostered AS (
    SELECT r.* FROM hr.roster_planned_leave(p_employee, 'CL', NULL) AS r
  ), totals AS (
    SELECT b.*, (SELECT coalesce(sum(n.minutes), 0) FROM earned AS n) AS earned,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_employee AND l.leave_type = 'compensatory' AND a.status = 'approved')
        + (SELECT r.charged * 480 FROM rostered AS r) AS used,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_employee AND l.leave_type = 'compensatory' AND a.status = 'submitted') AS pending,
      (SELECT r.kept * 480 FROM rostered AS r) AS planned
    FROM base AS b
  ), rest AS (
    SELECT l.expires_on, least(l.minutes, l.up_to - greatest(t.used - t.opening, 0)) AS minutes, l.expires_on < t.today AS expired
    FROM lot AS l CROSS JOIN totals AS t
    WHERE l.up_to > greatest(t.used - t.opening, 0)
  )
  SELECT jsonb_build_object(
    'set', t.is_set,
    'openingMinutes', t.opening,
    'isTest', coalesce(t.is_test, false),
    'setAt', t.set_at,
    'earnedMinutes', t.earned,
    'balanceMinutes', t.opening + t.earned - t.used,
    'pendingMinutes', t.pending,
    'plannedMinutes', t.planned,
    'availableMinutes', t.opening + t.earned - t.used - t.pending - t.planned,
    'nextExpiry', (SELECT jsonb_build_object('date', r.expires_on, 'minutes', sum(r.minutes)) FROM rest AS r
      WHERE NOT r.expired GROUP BY r.expires_on ORDER BY r.expires_on LIMIT 1),
    'expiredMinutes', (SELECT coalesce(sum(r.minutes), 0) FROM rest AS r WHERE r.expired))
  FROM totals AS t
$function$
;

CREATE OR REPLACE FUNCTION hr.leave_request_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  first_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '12 months')::date;
  stamp constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  kinds constant text[] := ARRAY['annual', 'sick', 'personal', 'official', 'funeral', 'marriage', 'prenatal', 'injury',
    'maternity', 'parental', 'compensatory'];
  last_month date;
  last_roster date;
  v_month date;
  v_date date;
  v_starts timestamptz;
  v_ends timestamptz;
  v_quote jsonb;
  v_minutes integer;
  v_note text;
  v_late text;
  v_previous bigint;
  v_case bigint;
  v_body jsonb;
  v_annual jsonb;
  v_comp jsonb;
  v_route record;
  v_day record;
  v_plan jsonb;
  v_problem text;
  v_type text;
  v_covers jsonb;
  v_items jsonb := '[]';
  v_item jsonb;
  v_changes jsonb := '[]';
  v_problems jsonb := '[]';
  v_some jsonb;
  v_person integer;
  -- 長假 is asked for by day: the first and the last day away.
  v_by_day boolean := coalesce(p_request->'byDay' = 'true'::jsonb, false);
  v_first date;
  v_last date;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit', 'swapConfirm', 'swapDecline') THEN
    RETURN hr.shift_swap_request(p_actor, p_request, p_switch);
  END IF;

  IF operation IN ('leaveQuote', 'leaveSubmit') AND p_request ? 'cancelCaseId' THEN
    RETURN hr.leave_cancel_request(p_actor, p_request, p_switch);
  END IF;

  IF operation = 'leaves' THEN
    IF coalesce(p_request->>'month', '') !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422, '請檢查請假月份。');
    END IF;
    v_month := (p_request->>'month' || '-01')::date;
    SELECT greatest(this_month, max(v.month_start)) INTO last_roster
    FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE v.status = 'effective' AND d.employee_id = p_actor;
    -- A year back and a year ahead, further while a roster or 長假 (sent or approved) goes on after that.
    SELECT greatest(last_roster, (this_month + interval '12 months')::date,
      max(date_trunc('month', (l.ends_at AT TIME ZONE 'Asia/Taipei') - interval '1 day')::date)) INTO last_month
    FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_actor AND l.by_day AND a.status IN ('submitted', 'approved');
    IF v_month < first_month OR v_month > last_month THEN
      RETURN hr.roster_approval_error(422, '請假紀錄只能查看前後一年內的月份。');
    END IF;
    IF p_request->>'date' IS NOT NULL THEN
      IF p_request->>'date' !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN hr.roster_approval_error(422, '請檢查請假日期。');
      END IF;
      v_date := (p_request->>'date')::date;
      -- The shift the 請假/調班 button of 我的打卡紀錄 opens with, or why that day cannot take leave.
      SELECT d.day_kind, g.starts_at, g.ends_at INTO v_day
      FROM hr.roster_day AS d
      JOIN hr.roster_version AS v ON v.version_id = d.version_id
      CROSS JOIN LATERAL (
        SELECT min(s.starts_at) AS starts_at, max(s.ends_at) AS ends_at FROM hr.roster_day_segments(d) AS s
      ) AS g
      WHERE d.employee_id = p_actor AND v.status = 'effective' AND d.work_date = v_date
      ORDER BY v.effective_at DESC, v.version_id DESC LIMIT 1;
      v_body := CASE
        WHEN NOT FOUND THEN jsonb_build_object('date', v_date, 'problem', '這天沒有已生效的班表。')
        WHEN v_day.day_kind <> 'work' OR v_day.starts_at IS NULL
          THEN jsonb_build_object('date', v_date, 'problem', '這天是休假，不需請假。')
        WHEN v_date < today - 7 THEN jsonb_build_object('date', v_date, 'problem', '只能補申請 7 天內的請假。')
        ELSE jsonb_build_object('date', v_date, 'start', v_day.starts_at, 'end', v_day.ends_at)
      END;
    END IF;
    v_starts := v_month::timestamp AT TIME ZONE 'Asia/Taipei';
    v_ends := (v_month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei';
    RETURN jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'today', today,
      'firstMonth', to_char(first_month, 'YYYY-MM'), 'lastMonth', to_char(last_month, 'YYYY-MM'),
      'annual', hr.annual_leave_balance(p_actor), 'comp', hr.comp_leave_balance(p_actor),
      -- 長假 counts the month's effective shifts inside it, since one can run over many months.
      'monthMinutes', (
        SELECT coalesce(sum(l.minutes), 0) FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p_actor AND a.status = 'approved' AND NOT l.by_day AND l.starts_at >= v_starts
          AND l.starts_at < v_ends) + (
        SELECT coalesce(round(sum(extract(epoch FROM upper(s.span) - lower(s.span))) / 60), 0)::integer
        FROM hr.employee_month_shifts(p_actor, v_month) AS s
        WHERE EXISTS (SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND a.status = 'approved' AND l.by_day
            AND NOT isempty(hr.leave_taken(l, s.work_date)))),
      -- Leave starting in the month, 長假 from the month it was sent to the one it ends in (a withdrawn or rejected one
      -- only where it was sent, one given back also where it started), swaps with either date in it, and 銷假 where it
      -- was sent or where what it gives back starts; the assignee is whoever the case waits for:
      -- every colleague who still has to agree while any does, then the manager on the current step.
      'applications', coalesce((
        SELECT jsonb_agg(x.item || jsonb_build_object('caseId', x.case_id::text, 'status', x.status,
          'submittedAt', x.submitted_at, 'blockReason', x.block_reason,
          'assignee', (
            SELECT string_agg(n.name, '、' ORDER BY s.position)
            FROM hr.approval_case_step AS s JOIN hr.employee AS n ON n.employee_id = s.employee_id
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action IN ('approve', 'confirm')
              AND s.status = 'waiting' AND NOT EXISTS (
                SELECT 1 FROM hr.approval_case_step AS e
                WHERE e.case_id = s.case_id AND e.action IN ('approve', 'confirm') AND e.status = 'waiting'
                  AND e.position < s.position AND NOT (e.action = 'confirm' AND s.action = 'confirm'))),
          'confirming', EXISTS (SELECT 1 FROM hr.approval_case_step AS s
            WHERE x.status = 'submitted' AND s.case_id = x.case_id AND s.action = 'confirm' AND s.status = 'waiting'),
          'declined', EXISTS (SELECT 1 FROM hr.approval_case_event AS ev
            WHERE ev.case_id = x.case_id AND ev.action = 'decline'))
          ORDER BY x.sort_at DESC, x.case_id DESC)
        FROM (
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, l.starts_at AS sort_at,
            jsonb_build_object('kind', 'leave', 'type', l.leave_type, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
              'minutes', l.minutes, 'byDay', l.by_day, 'days', CASE WHEN l.by_day
      THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - (l.starts_at AT TIME ZONE 'Asia/Taipei')::date END, 'late', l.late_reason IS NOT NULL, 'substitute', (SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.employee_id)
        FROM (SELECT x.employee_id, min(x.work_date) AS first_day FROM hr.leave_substitute AS x
          WHERE x.case_id = l.case_id GROUP BY x.employee_id) AS f
        JOIN hr.employee AS n ON n.employee_id = f.employee_id)) AS item
          FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
          WHERE l.employee_id = p_actor AND CASE
            WHEN NOT l.by_day THEN l.starts_at >= v_starts AND l.starts_at < v_ends
            WHEN a.status IN ('withdrawn', 'rejected') THEN a.submitted_at >= v_starts AND a.submitted_at < v_ends
            WHEN a.status = 'cancelled' THEN a.submitted_at >= v_starts AND a.submitted_at < v_ends
              OR l.starts_at >= v_starts AND l.starts_at < v_ends
            ELSE least(l.starts_at, a.submitted_at) < v_ends AND l.ends_at > v_starts END
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason,
            least(w.work_date, w.target_date)::timestamp AT TIME ZONE 'Asia/Taipei',
            jsonb_build_object('kind', 'swap', 'date', w.work_date, 'targetDate', w.target_date, 'target', t.name)
          FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
          JOIN hr.employee AS t ON t.employee_id = w.target_employee_id
          WHERE w.employee_id = p_actor AND (w.work_date >= v_month AND w.work_date < v_month + interval '1 month'
            OR w.target_date >= v_month AND w.target_date < v_month + interval '1 month')
          UNION ALL
          SELECT a.case_id, a.status, a.submitted_at, a.block_reason, coalesce(x.ends_at, l.starts_at),
            hr.leave_cancel_card(a.case_id)
              - ARRAY['applicant', 'employeeNo', 'unit', 'closedAt', 'status', 'blockReason', 'submittedAt']
              || jsonb_build_object('leaveCaseId', x.leave_case_id::text)
          FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
          JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
          WHERE x.employee_id = p_actor AND (a.submitted_at >= v_starts AND a.submitted_at < v_ends
            OR coalesce(x.ends_at, l.starts_at) >= v_starts AND coalesce(x.ends_at, l.starts_at) < v_ends)
        ) AS x
      ), '[]'::jsonb),
      -- 調班 and 代班 waiting for this employee to agree; a 代班人 is not told the type or the reason of the leave, and
      -- sees only the shifts they would take.
      'confirmations', coalesce((
        SELECT jsonb_agg(jsonb_build_object('caseId', a.case_id::text,
          'kind', CASE a.case_type WHEN 'shift_swap' THEN 'swap' WHEN 'leave_cancel' THEN 'cancel'
            ELSE 'substitute' END,
          'applicant', jsonb_build_object('name', e.name, 'unit', d.name), 'submittedAt', a.submitted_at,
          'reason', w.reason, 'changes', hr.roster_change_labels(CASE WHEN a.case_type IN ('leave', 'leave_cancel') THEN (
            SELECT jsonb_agg(c ORDER BY c->>'date') FROM jsonb_array_elements(hr.roster_case_changes(a.case_id)) AS c
            WHERE (c->>'employeeId')::integer = p_actor) ELSE hr.roster_case_changes(a.case_id) END))
          ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case_step AS s
        JOIN hr.approval_case AS a ON a.case_id = s.case_id
        JOIN hr.employee AS e ON e.employee_id = a.employee_id
        JOIN hr.department AS d ON d.department_id = a.department_id
        LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
        WHERE s.employee_id = p_actor AND s.action = 'confirm' AND s.status = 'waiting' AND a.status = 'submitted'
      ), '[]'::jsonb),
      -- The days from today to the end of next month this employee works, for the 調班 form's first field.
      'workDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day)) ORDER BY g.day)
        FROM generate_series(today::timestamp, date_trunc('month', today) + interval '2 months' - interval '1 day',
          interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'work'
      ), '[]'::jsonb),
      -- The days a leave can start or end on: the effective work days from the later of the month's first day and seven
      -- days ago to the end of the last month with an effective roster, with the times of each part of the shift.
      'leaveDays', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(m.day),
          'segments', m.day->'segments') ORDER BY g.day)
        FROM generate_series(greatest(v_month, today - 7)::timestamp,
          last_roster + interval '1 month' - interval '1 day', interval '1 day') AS g(day)
        CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
        WHERE m.day->>'kind' = 'work' AND jsonb_array_length(m.day->'segments') > 0
      ), '[]'::jsonb))
      || CASE WHEN v_body IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('prefill', v_body) END;
  END IF;

  IF operation = 'leaveRoute' THEN
    SELECT * INTO v_route FROM hr.approval_personal_route(p_actor, 'leave');
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '尚未設定所屬單位，無法送出簽核。'); END IF;
    RETURN jsonb_build_object('blockReason', v_route.reason, 'steps', (
      SELECT jsonb_agg(jsonb_build_object('position', s.position, 'employee', n.name, 'title', j.name,
        'action', s.action, 'status', 'waiting', 'departmentIds', to_jsonb(s.ids),
        'units', (SELECT jsonb_agg(d.name ORDER BY u.ordinality) FROM unnest(s.ids) WITH ORDINALITY AS u(id, ordinality)
          JOIN hr.department AS d ON d.department_id = u.id)) ORDER BY s.position)
      FROM (
        SELECT l.ordinality::integer AS position, (l.step->>'employee_id')::integer AS person,
          ARRAY(SELECT x::integer FROM jsonb_array_elements_text(l.step->'department_ids') AS x) AS ids,
          'approve' AS action
        FROM jsonb_array_elements(v_route.lower_steps) WITH ORDINALITY AS l(step, ordinality)
        UNION ALL
        SELECT jsonb_array_length(v_route.lower_steps) + 1, v_route.hospital_person, ARRAY[1], v_route.hospital_action
      ) AS s
      LEFT JOIN hr.employee AS n ON n.employee_id = s.person
      LEFT JOIN hr.job_title AS j ON j.job_title_id = n.job_title_id
    ));
  END IF;

  IF operation IN ('leaveQuote', 'leaveSubmit') THEN
    -- The page before 逐班代班人 named one 代班人 for the whole leave; sent now it would be lost, so it is refused.
    IF p_request ? 'substituteId' THEN
      RETURN hr.roster_approval_error(409, '頁面已更新，請重新整理後再試。');
    END IF;
    IF operation = 'leaveSubmit' AND (p_request->>'type' IS NULL OR NOT p_request->>'type' = ANY(kinds)) THEN
      RETURN hr.roster_approval_error(422, '請選擇假別。');
    END IF;
    IF v_by_day THEN
      IF coalesce(p_request->>'firstDate', '') !~ '^\d{4}-\d{2}-\d{2}$'
        OR coalesce(p_request->>'lastDate', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN hr.roster_approval_error(422, '請選擇開始與結束日期。');
      END IF;
      v_first := (p_request->>'firstDate')::date;
      v_last := (p_request->>'lastDate')::date;
      IF v_last < v_first THEN RETURN hr.roster_approval_error(422, '結束日不能早於開始日。'); END IF;
      IF v_last >= (v_first + interval '2 years')::date THEN
        RETURN hr.roster_approval_error(422, '長假一次最長 2 年。');
      END IF;
      IF p_request->>'type' = 'annual' THEN RETURN hr.roster_approval_error(422, '特休請改用「依班次」申請。'); END IF;
      IF p_request->>'type' = 'compensatory' THEN RETURN hr.roster_approval_error(422, '補休請改用「依班次」申請。'); END IF;
      v_starts := v_first::timestamp AT TIME ZONE 'Asia/Taipei';
      v_ends := (v_last + 1)::timestamp AT TIME ZONE 'Asia/Taipei';
      v_quote := hr.leave_day_quote(p_actor, v_first, v_last);
    ELSE
      IF coalesce(p_request->>'startsAt', '') !~ stamp OR coalesce(p_request->>'endsAt', '') !~ stamp THEN
        RETURN hr.roster_approval_error(422, '請以半小時為單位選擇時間。');
      END IF;
      v_starts := (p_request->>'startsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
      v_ends := (p_request->>'endsAt')::timestamp AT TIME ZONE 'Asia/Taipei';
      -- Rosters are published a month ahead, so a year of leave always reaches days without one; stopping here keeps a
      -- mistyped year from walking every day in between.
      IF greatest(v_starts, v_ends) - least(v_starts, v_ends) > interval '366 days' THEN
        RETURN hr.roster_approval_error(422, '請假期間有尚未生效的班表。');
      END IF;
      v_quote := hr.leave_quote(p_actor, least(v_starts, v_ends), greatest(v_starts, v_ends));
      -- Each end sits on the half-hour grid, or on the start or end of a shift the leave meets.
      IF EXISTS (
        SELECT 1 FROM unnest(ARRAY[v_starts, v_ends]) AS t(moment)
        WHERE extract(minute FROM t.moment AT TIME ZONE 'Asia/Taipei') NOT IN (0, 30) AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
          WHERE t.moment IN ((s->>'start')::timestamptz, (s->>'end')::timestamptz))
      ) THEN
        RETURN hr.roster_approval_error(422, '請以半小時為單位選擇時間。');
      END IF;
      IF v_ends <= v_starts THEN RETURN hr.roster_approval_error(422, '結束時間要晚於開始時間。'); END IF;
    END IF;
    -- 代班人 cover shifts one at a time: substitutes lists the date of each shift and the colleague asked to cover it.
    IF p_request ? 'substitutes' THEN
      IF jsonb_typeof(p_request->'substitutes') IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_request->'substitutes') > 62
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_request->'substitutes') AS c
          WHERE jsonb_typeof(c) IS DISTINCT FROM 'object' OR coalesce(c->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$'
            OR coalesce(c->>'employeeId', '') !~ '^\d{1,9}$')
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_request->'substitutes') AS c GROUP BY c->>'date' HAVING count(*) > 1) THEN
        RETURN hr.roster_approval_error(422, '請檢查代班人。');
      END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('date', (c->>'date')::date, 'employeeId', (c->>'employeeId')::integer,
          'shift', (SELECT s FROM jsonb_array_elements(v_quote->'shifts') AS s WHERE s->>'date' = c->>'date'))
          ORDER BY c->>'date'), '[]'::jsonb)
      INTO v_covers
      FROM jsonb_array_elements(p_request->'substitutes') AS c;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_covers) AS c WHERE c->>'shift' IS NULL) THEN
        RETURN hr.roster_approval_error(422, '代班的日期要是這次請假的班次。');
      END IF;
    END IF;

    IF operation = 'leaveSubmit' THEN
      IF jsonb_array_length(v_quote->'missingDates') > 0 THEN
        RETURN hr.roster_approval_error(422, '請假期間有尚未生效的班表。');
      END IF;
      IF (v_starts AT TIME ZONE 'Asia/Taipei')::date < today - 7 THEN
        RETURN hr.roster_approval_error(422, '只能補申請 7 天內的請假。');
      END IF;
      v_minutes := (v_quote->>'minutes')::integer;
      -- 長假 may cover no shift yet: its days are what is asked for.
      IF v_minutes = 0 AND NOT v_by_day THEN
        RETURN hr.roster_approval_error(422, '這段時間沒有需要請假的上班時段。');
      END IF;
      IF v_minutes < 30 AND NOT v_by_day THEN RETURN hr.roster_approval_error(422, '請假時數至少 0.5 小時。'); END IF;
      v_note := nullif(btrim(p_request->>'reason', blank), '');
      IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '請假說明最多 200 字。'); END IF;
      -- Leave that has already begun is a late request and says why; otherwise no late reason is kept. 長假 has begun
      -- once its first day is past.
      IF (CASE WHEN v_by_day THEN v_first < today ELSE v_starts < statement_timestamp() END) THEN
        v_late := btrim(p_request->>'lateReason', blank);
        IF coalesce(char_length(v_late), 0) NOT BETWEEN 1 AND 200 THEN
          RETURN hr.roster_approval_error(422, '請填寫補申請原因，最多 200 字。');
        END IF;
      END IF;
      IF p_request->>'previousCaseId' IS NOT NULL THEN
        IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
          RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
        END IF;
        v_previous := (p_request->>'previousCaseId')::bigint;
      END IF;
      -- One employee's leave and 補打卡 are sent one at a time (the same lock as 補打卡), so overlapping leave or a
      -- whole-shift leave beside a correction cannot slip in together. Every 代班人 is locked too, everyone in id
      -- order as 調班 does, so two requests for the same colleague on the same day cannot both pass.
      FOR v_person IN
        SELECT DISTINCT p.id FROM unnest(ARRAY[p_actor] || ARRAY(
          SELECT (c->>'employeeId')::integer FROM jsonb_array_elements(coalesce(v_covers, '[]'::jsonb)) AS c)) AS p(id)
        ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(7101, v_person);
      END LOOP;
    END IF;

    -- Each shift a 代班人 is asked to cover and the change it makes; then each colleague's shifts together, since
    -- covering neighbouring days must not overlap either.
    FOR v_item IN SELECT c FROM jsonb_array_elements(coalesce(v_covers, '[]'::jsonb)) AS c LOOP
      v_plan := hr.substitute_plan(p_actor, v_item->'shift', (v_item->>'employeeId')::integer, v_starts, v_ends);
      v_problem := v_plan->>'problem';
      IF v_problem IS NULL AND hr.roster_case_busy(ARRAY[(v_item->>'employeeId')::integer],
        ARRAY[(v_item->>'date')::date], NULL) THEN
        v_problem := '代班人這天已有處理中的調班或代班。';
      END IF;
      v_items := v_items || jsonb_build_array(jsonb_build_object('date', v_item->'date',
        'employeeId', v_item->'employeeId', 'change', v_plan->'changes'->0, 'problem', v_problem));
    END LOOP;
    FOR v_person IN SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(v_items) AS c LOOP
      SELECT jsonb_agg(c->'change') INTO v_some FROM jsonb_array_elements(v_items) AS c
      WHERE (c->>'employeeId')::integer = v_person AND c->>'problem' IS NULL;
      IF jsonb_array_length(v_some) > 1 AND hr.roster_case_overlap(v_some) THEN
        SELECT jsonb_agg(CASE WHEN (c->>'employeeId')::integer = v_person AND c->>'problem' IS NULL
            THEN c || jsonb_build_object('problem', '代班人接下這幾天的班後會重疊。') ELSE c END ORDER BY c->>'date')
        INTO v_items FROM jsonb_array_elements(v_items) AS c;
      END IF;
    END LOOP;
    SELECT coalesce(jsonb_agg(c->'change' ORDER BY c->>'date') FILTER (WHERE c->>'change' IS NOT NULL), '[]'::jsonb),
      coalesce(jsonb_agg(jsonb_build_object('date', c->'date', 'problem', c->'problem') ORDER BY c->>'date')
        FILTER (WHERE c->>'problem' IS NOT NULL), '[]'::jsonb)
    INTO v_changes, v_problems
    FROM jsonb_array_elements(v_items) AS c;

    IF operation = 'leaveQuote' THEN
      -- Each shift from today on lists the colleagues of the applicant's unit who could cover it on its own: active,
      -- off that day on an effective roster, in no other 調班 or 代班 that day, and not overlapping their own days.
      RETURN jsonb_set(v_quote, '{shifts}', coalesce((
        SELECT jsonb_agg(CASE WHEN (s->>'date')::date < today THEN s ELSE s || jsonb_build_object('candidates', coalesce((
            SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
              ORDER BY e.employee_no)
            FROM hr.employee AS me
            JOIN hr.employee AS e ON e.department_id = me.department_id
            LEFT JOIN hr.department AS d ON d.department_id = e.department_id
            CROSS JOIN LATERAL (SELECT hr.roster_effective_day(e.employee_id, (s->>'date')::date) AS day) AS r
            WHERE me.employee_id = p_actor AND e.employee_id <> p_actor AND e.employment_status = 'active'
              AND CASE WHEN r.day->>'kind' = 'off'
                THEN NOT hr.roster_case_busy(ARRAY[e.employee_id], ARRAY[(s->>'date')::date], NULL)
                  AND hr.substitute_plan(p_actor, s, e.employee_id, v_starts, v_ends)->>'problem' IS NULL
                ELSE false END), '[]'::jsonb)) END ORDER BY x.ordinality)
        FROM jsonb_array_elements(v_quote->'shifts') WITH ORDINALITY AS x(s, ordinality)), '[]'::jsonb))
        || jsonb_build_object('late', CASE WHEN v_by_day THEN v_first < today ELSE v_starts < statement_timestamp() END,
          'substitutes', CASE WHEN v_covers IS NOT NULL
          THEN jsonb_build_object('changes', hr.roster_change_labels(v_changes), 'problems', v_problems) END);
    END IF;

    IF EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = p_actor AND a.status IN ('submitted', 'approved')
        -- 長假 goes by work dates, so an overnight shift ending on its first morning is not part of it.
        AND CASE
          WHEN l.by_day = v_by_day THEN tstzrange(l.starts_at, l.ends_at) && tstzrange(v_starts, v_ends)
          WHEN v_by_day THEN EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS s
            WHERE (s->>'date')::date BETWEEN v_first AND v_last)
          ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
            WHERE NOT isempty(hr.leave_taken(l, (s->>'date')::date))) END
    ) THEN
      RETURN hr.roster_approval_error(409, '這段時間已有請假申請。');
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_quote->'shifts') AS s
      JOIN hr.punch_correction AS c ON c.employee_id = p_actor AND c.work_date = (s->>'date')::date
      JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE (s->>'whole')::boolean AND a.status IN ('submitted', 'approved')
    ) THEN
      RETURN hr.roster_approval_error(422, '這班已申請補打卡，不能整班請假。');
    END IF;
    IF p_request->>'type' = 'annual' THEN
      v_annual := hr.annual_leave_balance(p_actor);
      IF NOT (v_annual->>'set')::boolean THEN
        RETURN hr.roster_approval_error(422, '尚未設定特休起始餘額，請洽人事。');
      END IF;
      IF (v_annual->>'availableMinutes')::integer < v_minutes THEN
        RETURN hr.roster_approval_error(422, '特休餘額不足。');
      END IF;
    ELSIF p_request->>'type' = 'compensatory' THEN
      v_comp := hr.comp_leave_balance(p_actor);
      IF (v_comp->>'availableMinutes')::integer < v_minutes THEN
        RETURN hr.roster_approval_error(422, '補休餘額不足。');
      END IF;
    END IF;
    -- 長假 also meets a 調班 or 代班 that would give the applicant a shift on a day off inside it.
    IF hr.roster_case_busy(ARRAY[p_actor], CASE WHEN v_by_day
      THEN ARRAY(SELECT g.day::date FROM generate_series(v_first::timestamp, v_last::timestamp, interval '1 day') AS g(day))
      ELSE ARRAY(SELECT (s->>'date')::date FROM jsonb_array_elements(v_quote->'shifts') AS s) END, NULL) THEN
      RETURN hr.roster_approval_error(409, CASE WHEN v_by_day THEN '這段期間已有處理中的調班或代班申請。'
        ELSE '這班已有處理中的調班或代班申請。' END);
    END IF;
    SELECT c INTO v_item FROM jsonb_array_elements(v_items) AS c WHERE c->>'problem' IS NOT NULL
    ORDER BY c->>'date' LIMIT 1;
    IF FOUND THEN
      RETURN hr.roster_approval_error(
        CASE WHEN v_item->>'problem' = '代班人這天已有處理中的調班或代班。' THEN 409 ELSE 422 END,
        to_char((v_item->>'date')::date, 'FMMM') || ' 月 ' || to_char((v_item->>'date')::date, 'FMDD') || ' 日：'
          || (v_item->>'problem'));
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'leave' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;

    -- Each 代班人 confirms once, in the order of the first shift they cover, before any manager.
    BEGIN
      v_case := hr.approval_case_open(p_actor, 'leave', v_previous, p_switch,
        ARRAY(SELECT (c->>'employeeId')::integer FROM jsonb_array_elements(v_items) AS c ORDER BY c->>'date'));
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.leave_request(case_id, employee_id, leave_type, starts_at, ends_at, minutes, shifts, reason,
      late_reason, by_day)
    VALUES (v_case, p_actor, p_request->>'type', v_starts, v_ends, v_minutes, v_quote->'shifts', v_note, v_late,
      v_by_day);
    INSERT INTO hr.leave_substitute(case_id, work_date, employee_id, before_day, after_day)
    SELECT v_case, (c->>'date')::date, (c->>'employeeId')::integer, c->'change'->'before', c->'change'->'after'
    FROM jsonb_array_elements(v_items) AS c;
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('leaveWithdraw', 'leaveCase') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查請假申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'leaveWithdraw' THEN
      IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
        WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel')) THEN
        RETURN hr.roster_approval_error(404, '找不到這件請假申請。');
      END IF;
      RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, p_switch);
    END IF;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    v_body := CASE v_type WHEN 'shift_swap' THEN hr.shift_swap_detail(p_actor, v_case)
      WHEN 'leave_cancel' THEN hr.leave_cancel_detail(p_actor, v_case)
      ELSE hr.leave_request_detail(p_actor, v_case) END;
    RETURN coalesce(v_body, hr.roster_approval_error(404, '找不到這件請假申請。'));
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查請假操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '請假資料格式有誤。');
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.leave_request_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('canCancel', l.employee_id = p_actor AND v.body->>'status' = 'approved'
      AND NOT EXISTS (SELECT 1 FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
        WHERE x.leave_case_id = l.case_id AND a.status = 'submitted')
      AND CASE WHEN l.by_day THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - 1
        ELSE (SELECT max((s->>'date')::date) FROM jsonb_array_elements(l.shifts) AS s) END
        >= (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date - 7,
    'cancellations', coalesce((
      SELECT jsonb_agg(jsonb_build_object('caseId', x.case_id::text, 'status', a.status, 'endsAt', x.ends_at,
        'beforeEndsAt', x.before_ends_at, 'submittedAt', a.submitted_at) ORDER BY x.case_id DESC)
      FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
      WHERE x.leave_case_id = l.case_id AND hr.approval_case_view(p_actor, x.case_id) IS NOT NULL), '[]'::jsonb),
    'leave', jsonb_build_object(
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'startsAt', l.starts_at, 'endsAt', l.ends_at,
    'originalEndsAt', (
      SELECT x.before_ends_at FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
      WHERE x.leave_case_id = l.case_id AND x.ends_at IS NOT NULL AND a.status = 'approved'
      ORDER BY x.case_id LIMIT 1),
    'minutes', l.minutes, 'byDay', l.by_day, 'days', CASE WHEN l.by_day
      THEN (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - (l.starts_at AT TIME ZONE 'Asia/Taipei')::date END,
    'shifts', l.shifts, 'reason', CASE WHEN NOT h.hidden THEN l.reason END,
    'lateReason', CASE WHEN NOT h.hidden THEN l.late_reason END,
    'annual', CASE WHEN NOT h.hidden THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'comp', CASE WHEN NOT h.hidden THEN c.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (c.balance->>'balanceMinutes')::integer - l.minutes END) END,
    'substitutes', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', s.work_date, 'employeeId', s.employee_id, 'name', c.name,
          'unit', cd.name, 'status', coalesce(st.status, 'waiting'),
          'change', jsonb_build_object('employeeId', s.employee_id, 'employee', c.name, 'date', s.work_date,
            'before', hr.roster_day_label(s.before_day), 'after', hr.roster_day_label(s.after_day)))
        ORDER BY s.work_date)
      FROM hr.leave_substitute AS s
      JOIN hr.employee AS c ON c.employee_id = s.employee_id
      LEFT JOIN hr.department AS cd ON cd.department_id = c.department_id
      LEFT JOIN hr.approval_case_step AS st
        ON st.case_id = s.case_id AND st.action = 'confirm' AND st.employee_id = s.employee_id
      WHERE s.case_id = l.case_id), '[]'::jsonb)),
    'hours', CASE WHEN h.managing THEN hr.case_month_hours(l.case_id) END)
  FROM hr.leave_request AS l
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, l.case_id) AS body) AS v
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = l.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) AS managing
  ) AS r
  CROSS JOIN LATERAL (
    SELECT r.managing,
      -- By the confirming step, which stays when an early end takes their shift off the leave.
      EXISTS (SELECT 1 FROM hr.approval_case_step AS s
        WHERE s.case_id = l.case_id AND s.employee_id = p_actor AND s.action = 'confirm')
        AND l.employee_id <> p_actor AND NOT r.managing AS hidden
  ) AS h
  LEFT JOIN LATERAL (
    SELECT hr.annual_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'annual'
  ) AS b ON true
  LEFT JOIN LATERAL (
    SELECT hr.comp_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'compensatory'
  ) AS c ON true
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$function$
;

CREATE OR REPLACE FUNCTION hr.leave_cancel_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT v.body || jsonb_build_object('cancel', jsonb_build_object('leaveCaseId', x.leave_case_id::text,
    'type', CASE WHEN NOT h.hidden THEN l.leave_type END, 'byDay', l.by_day, 'startsAt', l.starts_at,
    'endsAt', x.ends_at, 'beforeEndsAt', x.before_ends_at, 'days', p.plan->'days', 'minutes', p.plan->'minutes',
    'shifts', CASE WHEN h.hidden THEN '[]'::jsonb ELSE p.plan->'shifts' END,
    -- The leave as it was sent, for the shifts to choose from when a returned 銷假 is sent again.
    'beforeShifts', CASE WHEN h.hidden THEN '[]'::jsonb ELSE x.before_shifts END,
    'changes', hr.roster_change_labels((
      SELECT jsonb_agg(c ORDER BY c->>'date') FROM jsonb_array_elements(x.covers) AS c
      WHERE NOT h.hidden OR (c->>'employeeId')::integer = p_actor)),
    'emptyDays', p.plan->'emptyDays', 'unrosteredDays', p.plan->'unrosteredDays',
    'problem', CASE WHEN v.body->>'status' = 'submitted' AND NOT h.hidden THEN p.plan->>'problem' END,
    'reason', CASE WHEN NOT h.hidden THEN x.reason END,
    'annual', CASE WHEN NOT h.hidden AND l.leave_type = 'annual' THEN b.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer + x.minutes END) END,
    'comp', CASE WHEN NOT h.hidden THEN k.balance || jsonb_build_object('afterMinutes',
      CASE WHEN v.body->>'status' = 'submitted' THEN (k.balance->>'balanceMinutes')::integer + x.minutes END) END),
    'hours', CASE WHEN r.managing THEN hr.case_month_hours(x.case_id) END)
  FROM hr.leave_cancellation AS x
  JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, x.case_id) AS body) AS v
  CROSS JOIN LATERAL (SELECT hr.leave_cancel_plan(x.leave_case_id, x.ends_at, x.case_id) AS plan) AS p
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM hr.approval_case_step AS s
      WHERE s.case_id = x.case_id AND s.employee_id = p_actor AND s.action IN ('approve', 'decide', 'notify')
    ) AS managing
  ) AS r
  CROSS JOIN LATERAL (SELECT x.employee_id <> p_actor AND NOT r.managing AS hidden) AS h
  CROSS JOIN LATERAL (SELECT hr.annual_leave_balance(l.employee_id) AS balance) AS b
  LEFT JOIN LATERAL (
    SELECT hr.comp_leave_balance(l.employee_id) AS balance WHERE l.leave_type = 'compensatory'
  ) AS k ON true
  WHERE x.case_id = p_case AND v.body IS NOT NULL
$function$
;

CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
  v_type text;
  v_kinds text[];
  v_changes jsonb;
  outcome jsonb;
  problem jsonb;
BEGIN
  IF operation = 'approvalInbox' THEN
    v_type := p_request->>'type';
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change', 'leave', 'overtime') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    v_kinds := CASE v_type WHEN 'leave' THEN ARRAY['leave', 'shift_swap', 'leave_cancel']
      WHEN 'punch_correction' THEN ARRAY['punch_correction', 'overtime_correction'] ELSE ARRAY[v_type] END;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) WHEN 'overtime' THEN hr.overtime_card(a.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action IN ('approve', 'confirm') AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id) WHEN 'overtime' THEN hr.overtime_card(a.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE r.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(r.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(r.case_id) WHEN 'overtime' THEN hr.overtime_card(r.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(r.case_id)
          ELSE hr.profile_change_card(r.case_id) END ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, a.case_type, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = ANY(v_kinds)
          GROUP BY ev.case_id, a.case_type
        ) AS r
      ), '[]'::jsonb));
  END IF;

  IF operation IN ('approvalCase', 'approvalReview') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    IF operation = 'approvalCase' THEN
      IF v_type = 'leave' THEN
        RETURN coalesce(hr.leave_request_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件請假申請。'));
      END IF;
      IF v_type = 'shift_swap' THEN
        RETURN coalesce(hr.shift_swap_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件調班申請。'));
      END IF;
      IF v_type = 'leave_cancel' THEN
        RETURN coalesce(hr.leave_cancel_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件銷假申請。'));
      END IF;
      IF v_type = 'profile_change' THEN
        RETURN coalesce(hr.profile_change_detail(p_actor, v_case),
          hr.roster_approval_error(404, '找不到這件個人資料申請。'));
      END IF;
      IF v_type = 'overtime' THEN
        RETURN coalesce(hr.overtime_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件加班申請。'));
      END IF;
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.overtime_correction_detail(p_actor, v_case),
        hr.roster_approval_error(404, '找不到這件補打卡申請。'));
    END IF;
    IF v_type IS NULL THEN
      RETURN hr.roster_approval_error(404, '找不到這件補打卡申請。');
    END IF;
    IF p_request->>'decision' IS NULL OR p_request->>'decision' NOT IN ('approve', 'return', 'reject') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核動作。');
    END IF;
    IF jsonb_typeof(p_request->'position') IS DISTINCT FROM 'number' OR p_request->>'position' !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核關卡。');
    END IF;
    IF p_request->>'hospitalAction' IS NOT NULL AND p_request->>'hospitalAction' NOT IN ('approve', 'notify') THEN
      RETURN hr.roster_approval_error(400, '請檢查院級動作。');
    END IF;
    IF v_type IN ('leave', 'shift_swap', 'leave_cancel') THEN
      -- The approval that makes the case effective also makes its roster changes (a 調班, or the 代班人 taking the
      -- shift), and a 銷假 changes its leave. 特休 and 補休 are checked against the balance again: an
      -- opening balance lowered after the request was sent must not leave a negative balance. Either problem undoes the approval and the case stays open.
      BEGIN
        outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
          p_request->>'reason', p_request->>'hospitalAction', p_switch);
        IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
          RETURN outcome;
        END IF;
        IF v_type = 'leave_cancel' THEN
          PERFORM hr.leave_cancel_apply(v_case, p_actor);
          RETURN outcome;
        END IF;
        v_changes := hr.roster_case_changes(v_case);
        IF jsonb_array_length(v_changes) > 0 THEN
          PERFORM hr.roster_case_apply(v_case, p_actor, v_changes);
        END IF;
        IF EXISTS (
          SELECT 1 FROM hr.leave_request AS l
          WHERE l.case_id = v_case AND l.leave_type = 'annual'
            AND coalesce((hr.annual_leave_balance(l.employee_id)->>'balanceMinutes')::integer, -1) < 0
        ) THEN
          RAISE EXCEPTION USING ERRCODE = 'P7103', MESSAGE = '特休餘額不足，請退回申請人。';
        END IF;
        IF EXISTS (
          SELECT 1 FROM hr.leave_request AS l
          WHERE l.case_id = v_case AND l.leave_type = 'compensatory'
            AND (hr.comp_leave_balance(l.employee_id)->>'balanceMinutes')::integer < 0
        ) THEN
          RAISE EXCEPTION USING ERRCODE = 'P7103', MESSAGE = '補休餘額不足，請退回申請人。';
        END IF;
        RETURN outcome;
      EXCEPTION WHEN SQLSTATE 'P7103' OR SQLSTATE 'P7104' THEN
        RETURN hr.roster_approval_error(409, SQLERRM);
      END;
    END IF;
    IF v_type IN ('punch_correction', 'overtime', 'overtime_correction') THEN
      RETURN hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
    END IF;
    BEGIN
      outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
      IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
        RETURN outcome;
      END IF;
      problem := hr.profile_change_apply(v_case);
      IF problem IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = problem->>'error';
      END IF;
      RETURN outcome;
    EXCEPTION WHEN SQLSTATE 'P7102' THEN
      RETURN hr.roster_approval_error(409, SQLERRM);
    END;
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查簽核操作。');
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_draft_save(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  -- 特休假 and 補休假 take 8 hours a day off the person's balance of that leave.
  leave constant text := CASE WHEN p_kind='off' THEN CASE p_code WHEN 'AL' THEN '特休' WHEN 'CL' THEN '補休' END END;
  past constant boolean := p_month < date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  balance jsonb;
  before_minutes integer;
  after_minutes integer;
  result jsonb;
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 THEN
    RETURN hr.roster_approval_error(422,'請檢查日期、班別、備註及時段起訖。');
  END IF;

  -- 請假 and 調班 take a person's lock before the roster's; planning 特休假 or 補休假 does too, so no hour is used twice.
  IF leave IS NOT NULL THEN PERFORM pg_advisory_xact_lock(7101,p_employee_id); END IF;
  -- Use the same lock order as approval dispatch and draft saves across adjacent months.
  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_member_can_write(p_viewer_id,p_unit_id,p_employee_id) THEN
    RETURN hr.roster_approval_error(403,'只能編輯自己或直屬單位成員的班表。');
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_member_submission AS s
    WHERE s.department_id=p_unit_id AND s.month_start=p_month AND s.employee_id=p_employee_id AND s.status='submitted'
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出，請重新載入。'); END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status IN ('submitted','effective')
      AND d.employee_id=p_employee_id
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出或生效，請重新載入。'); END IF;
  -- An approved 長假 day takes no shift; clearing one drafted before stays possible.
  IF p_kind IS NOT NULL AND EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
    CROSS JOIN unnest(p_dates) AS d(work_date)
    WHERE l.employee_id=p_employee_id AND l.by_day AND a.status='approved'
      AND NOT isempty(hr.leave_taken(l,d.work_date))
  ) THEN RETURN hr.roster_approval_error(422,'選取的日期已核准長假，不能排班。'); END IF;

  IF leave IS NULL THEN
    RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
  END IF;

  balance:=CASE p_code WHEN 'CL' THEN hr.comp_leave_balance(p_employee_id) ELSE hr.annual_leave_balance(p_employee_id) END;
  IF p_code='AL' AND NOT coalesce((balance->>'set')::boolean,false) THEN
    RETURN hr.roster_approval_error(422,'尚未設定特休起始餘額，請洽人事。');
  END IF;
  -- The balance leaves out drafts of past months, so their days of this leave are counted here.
  before_minutes:=(balance->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
    SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
      AND d.day_kind='off' AND d.shift_code=p_code) ELSE 0 END;
  BEGIN
    result:=hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
    IF result?'error' THEN RETURN result; END IF;
    balance:=CASE p_code WHEN 'CL' THEN hr.comp_leave_balance(p_employee_id) ELSE hr.annual_leave_balance(p_employee_id) END;
    after_minutes:=(balance->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
      SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
      WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
        AND d.day_kind='off' AND d.shift_code=p_code) ELSE 0 END;
    -- Saving days already planned again, with another note, stays possible when the balance has fallen below zero.
    IF after_minutes<0 AND after_minutes<before_minutes THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
  EXCEPTION WHEN SQLSTATE 'P7105' THEN
    after_minutes:=greatest(cardinality(p_dates)+floor(after_minutes/480.0)::integer,0);
    RETURN hr.roster_approval_error(422,CASE WHEN after_minutes=0 THEN leave || '餘額不足 8 小時，不能排' || leave || '假。'
      ELSE leave || '餘額不足，這次最多可排 ' || after_minutes || ' 天。' END);
  END;
  RETURN result;
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_member_submit(p_actor integer, p_unit integer, p_employee integer, p_month date, p_revision integer, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  draft hr.roster_version%ROWTYPE;
  submission bigint;
  days jsonb;
  conflict date;
  available integer;
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 OR p_revision IS NULL OR p_revision<0 THEN
    RETURN hr.roster_approval_error(422,'請檢查班表月份及版本。');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_member_can_write(p_actor,p_unit,p_employee) THEN
    RETURN hr.roster_approval_error(403,'只能送出自己或直屬單位成員的班表。');
  END IF;
  SELECT s.submission_id INTO submission FROM hr.roster_member_submission AS s
  WHERE s.department_id=p_unit AND s.month_start=p_month AND s.employee_id=p_employee AND s.status='submitted';
  IF FOUND THEN RETURN jsonb_build_object('submissionId',submission::text); END IF;

  PERFORM pg_advisory_xact_lock(8291,p_employee);
  SELECT v.* INTO draft FROM hr.roster_version AS v
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft' FOR UPDATE;
  IF NOT FOUND AND p_revision=0 AND NOT EXISTS (
    SELECT 1 FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status IN ('submitted','effective')
  ) THEN RETURN hr.roster_approval_error(422,'請先排定至少一筆班次或休假。'); END IF;
  IF draft.revision IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409,'班表已變更或送出，請重新載入。');
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
      AND (d.work_date<p_month OR d.work_date>=p_month+interval '1 month')
  ) THEN RETURN hr.roster_approval_error(422,'班表含有不適用的日期，請核對後重送。'); END IF;
  SELECT min(d.work_date) INTO conflict
  FROM hr.roster_day AS d JOIN hr.leave_request AS l ON l.employee_id=d.employee_id AND l.by_day
  JOIN hr.approval_case AS a ON a.case_id=l.case_id AND a.status='approved'
  WHERE d.version_id=draft.version_id AND d.employee_id=p_employee AND d.day_kind='work'
    AND NOT isempty(hr.leave_taken(l,d.work_date));
  IF conflict IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,to_char(conflict,'FMMM') || ' 月 ' || to_char(conflict,'FMDD')
      || ' 日已核准長假，請先清除當天的班次。');
  END IF;

  SELECT d.work_date INTO conflict
  FROM hr.roster_day AS d CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
  JOIN hr.roster_day AS other ON other.employee_id=d.employee_id AND other.work_date BETWEEN d.work_date-1 AND d.work_date+1
  JOIN hr.roster_version AS other_version ON other_version.version_id=other.version_id
  CROSS JOIN LATERAL hr.roster_day_segments(other) AS other_segment
  WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
    AND other_version.status IN ('draft','submitted','effective')
    AND (other.version_id<>draft.version_id OR (s.roster_day_id,s.segment_no)<(other_segment.roster_day_id,other_segment.segment_no))
    AND NOT (other_version.status='effective' AND other_version.department_id=p_unit AND other_version.month_start=p_month)
    AND hr.roster_paid_ranges(d.shift_code,d.work_date,s.starts_at,s.ends_at)
      && hr.roster_paid_ranges(other.shift_code,other.work_date,other_segment.starts_at,other_segment.ends_at)
  ORDER BY d.work_date LIMIT 1;
  IF FOUND THEN
    RETURN hr.roster_approval_error(422,'班次在 ' || to_char(conflict,'YYYY-MM-DD') || ' 發生重疊，請核對後重送。');
  END IF;

  days:=hr.roster_member_snapshot(draft.version_id,p_employee);
  IF days='[]'::jsonb THEN RETURN hr.roster_approval_error(422,'請先排定至少一筆班次或休假。'); END IF;

  BEGIN
    INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,snapshot)
    VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,days)
    RETURNING submission_id INTO submission;
    INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
    -- 特休假 and 補休假 are checked for the last time here, with this month counted; sending the unit and approving do not check them,
    -- so one person's balance cannot hold up the unit.
    IF EXISTS (
      SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
        AND d.day_kind='off' AND d.shift_code='AL'
    ) THEN
      available:=(hr.annual_leave_balance(p_employee)->>'availableMinutes')::integer;
      IF available IS NULL OR available<0 THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
    END IF;
    IF EXISTS (
      SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
        AND d.day_kind='off' AND d.shift_code='CL'
    ) THEN
      available:=(hr.comp_leave_balance(p_employee)->>'availableMinutes')::integer;
      IF available<0 THEN RAISE EXCEPTION USING ERRCODE='P7106'; END IF;
    END IF;
  EXCEPTION WHEN SQLSTATE 'P7105' THEN
    RETURN hr.roster_approval_error(422,CASE WHEN available IS NULL THEN '尚未設定特休起始餘額，請洽人事。'
      ELSE '特休餘額不足 ' || trim_scale(round(-available/60.0,1)) || ' 小時，請減少特休假後再送出。' END);
  WHEN SQLSTATE 'P7106' THEN
    RETURN hr.roster_approval_error(422,'補休餘額不足 '
      || concat_ws(' ', nullif(-available/60,0) || ' 小時', nullif(-available%60,0) || ' 分') || '，請減少補休假後再送出。');
  END;
  RETURN jsonb_build_object('submissionId',submission::text);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_member_states(p_actor integer, p_unit integer, p_month date, p_due_day integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH visibility AS (
    SELECT hr.has_system_admin_grant(p_actor) OR EXISTS (
      SELECT 1 FROM hr.roster_approval_path(p_unit) AS p
      JOIN hr.roster_approval_managers() AS m USING (department_id) WHERE m.employee_id=p_actor
    ) AS view_all
    WHERE hr.roster_approval_scope(p_actor,p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), actions AS (
    SELECT m.*,v.status AS version_status,hr.roster_member_can_write(p_actor,p_unit,m.employee_id) AS can_write
    FROM visibility
    CROSS JOIN hr.roster_packet_members(p_unit,p_month,true) AS m
    LEFT JOIN hr.roster_version AS v USING(version_id)
    WHERE visibility.view_all OR m.employee_id=p_actor
  )
  SELECT coalesce(jsonb_object_agg(a.employee_id::text,jsonb_strip_nulls(jsonb_build_object(
    'status',a.status,
    'canEdit',a.can_write AND a.status IN ('draft','returned'),
    'canSubmit',a.can_write AND a.status IN ('draft','returned'),
    'canWithdraw',a.can_write AND a.status='submitted' AND a.version_status IS NOT DISTINCT FROM 'draft'
      AND a.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(a.submission_id),
    'submissionId',a.submission_id::text,
    'reason',CASE WHEN a.status='returned' THEN a.reason END,
    -- What the person can still plan as 特休假 and 補休假, for whoever plans their days.
    'annualLeave',CASE WHEN a.can_write THEN (
      SELECT jsonb_build_object('set',b.body->'set','availableMinutes',b.body->'availableMinutes')
      FROM (SELECT hr.annual_leave_balance(a.employee_id) AS body) AS b) END,
    'compLeave',CASE WHEN a.can_write THEN (
      SELECT jsonb_build_object('set',b.body->'set','availableMinutes',b.body->'availableMinutes')
      FROM (SELECT hr.comp_leave_balance(a.employee_id) AS body) AS b) END,
    -- Approved 長假 around the month, for the days that take no shift.
    'longLeaves',nullif(hr.long_leaves(ARRAY[a.employee_id],p_month-7,(p_month+interval '1 month')::date+6,true),'[]'::jsonb)
  ))),'{}'::jsonb) FROM actions AS a
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_swap_changes(p_days jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 特休假 and 補休假 are the person's own and do not go to the colleague, whose day becomes 一般休假.
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', CASE WHEN theirs.day->>'kind' = 'off' AND theirs.day->>'code' IN ('AL', 'CL')
        THEN theirs.day || (SELECT jsonb_build_object('code', t.code, 'name', t.name, 'shiftTypeId', t.shift_type_id)
          FROM hr.roster_shift_type AS t WHERE t.department_id IS NULL AND t.kind = 'off' AND t.code = 'R')
        ELSE theirs.day END) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$function$
;

CREATE OR REPLACE FUNCTION hr.employee_maintenance_record(p_employee integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH RECURSIVE held AS (
    SELECT m.* FROM hr.department_manager AS m
    WHERE m.employee_id = p_employee
      AND (m.end_date IS NULL OR m.end_date >= (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date)
  ), origin AS (
    SELECT e.department_id FROM hr.employee AS e WHERE e.employee_id = p_employee
    UNION
    SELECT h.department_id FROM held AS h
  ), lineage AS (
    SELECT o.department_id AS origin_id, d.parent_id, d.name, 0 AS up
    FROM origin AS o JOIN hr.department AS d ON d.department_id = o.department_id
    UNION ALL
    SELECT l.origin_id, d.parent_id, d.name, l.up + 1
    FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.parent_id
  ), paths AS (
    SELECT l.origin_id,
      coalesce(string_agg(l.name, '／' ORDER BY l.up DESC) FILTER (WHERE l.parent_id IS NOT NULL),
        string_agg(l.name, '／')) AS path
    FROM lineage AS l GROUP BY l.origin_id
  )
  SELECT jsonb_build_object(
    'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'gender', e.gender,
    'birthDate', e.birth_date, 'nationalId', e.national_id,
    'unitId', e.department_id,
    'unitPath', (SELECT p.path FROM paths AS p WHERE p.origin_id = e.department_id),
    'jobTitleId', e.job_title_id, 'jobDutyId', e.job_duty_id, 'employmentTypeId', e.employment_type_id,
    'jobTitle', jt.name, 'jobDuty', jd.name, 'employmentType', et.name, 'employment', e.employment_status,
    'hireDate', e.hire_date, 'resignDate', e.resign_date,
    'mobilePhone', e.mobile_phone, 'phoneArea', e.phone_area, 'phoneNumber', e.phone_number, 'phoneExt', e.phone_ext,
    'email', e.email, 'addressCity', e.address_city, 'addressDistrict', e.address_district,
    'addressDetail', e.address_detail,
    'attendanceRequired', e.attendance_required, 'attendanceExceptionReason', e.attendance_exception_reason,
    'note', e.note, 'avatarUrl', b.picture_url, 'lineBoundAt', b.bound_at,
    'createdAt', e.created_at, 'updatedAt', e.updated_at,
    'managerRoles', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', h.department_manager_id, 'unitId', h.department_id, 'unitPath', p.path,
          'role', h.role, 'start', h.start_date, 'end', h.end_date,
          'inPolicy', EXISTS (SELECT 1 FROM hr.approval_policy AS ap WHERE ap.hospital_manager_id = h.department_manager_id))
        ORDER BY p.path, h.department_id, h.start_date NULLS FIRST, h.department_manager_id)
      FROM held AS h JOIN paths AS p ON p.origin_id = h.department_id
    ), '[]'::jsonb),
    'education', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', ed.employee_education_id, 'school', ed.school_name,
          'major', ed.major_name, 'highest', ed.is_highest)
        ORDER BY ed.is_highest DESC, ed.school_name, ed.major_name NULLS FIRST, ed.employee_education_id)
      FROM hr.employee_education AS ed WHERE ed.employee_id = e.employee_id
    ), '[]'::jsonb),
    'licenses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', l.employee_license_id, 'licenseTypeId', l.license_type_id,
          'name', l.license_name, 'certificateNo', l.certificate_no,
          'validFrom', l.valid_from, 'validTo', l.valid_to, 'noExpiry', l.has_no_expiry, 'status', l.validity_status)
        ORDER BY l.license_name, l.valid_from NULLS FIRST, l.employee_license_id)
      FROM hr.v_employee_license AS l WHERE l.employee_id = e.employee_id
    ), '[]'::jsonb),
    'punchAccounts', coalesce((
      SELECT jsonb_agg(jsonb_build_object('device', pd.name, 'deviceUserNo', dm.device_user_no, 'active', pd.is_active)
        ORDER BY pd.punch_device_id, dm.device_user_no)
      FROM hr.employee_device_mapping AS dm JOIN hr.punch_device AS pd ON pd.punch_device_id = dm.punch_device_id
      WHERE dm.employee_id = e.employee_id
    ), '[]'::jsonb),
    'punchAccount', (
      SELECT CASE WHEN count(DISTINCT dm.device_user_no) = 1 THEN min(dm.device_user_no::text) END
      FROM hr.employee_device_mapping AS dm JOIN hr.punch_device AS pd ON pd.punch_device_id = dm.punch_device_id
      WHERE dm.employee_id = e.employee_id AND pd.is_active
    ),
    'history', coalesce((
      SELECT jsonb_agg(jsonb_build_object('at', h.occurred_at, 'action', h.action,
          'actor', CASE WHEN a.employee_id IS NOT NULL THEN
            jsonb_build_object('employeeId', a.employee_id, 'employeeNo', a.employee_no, 'name', a.name) END,
          'changes', h.changes) ORDER BY h.occurred_at DESC, h.event_id DESC)
      FROM (
        SELECT c.event_id, c.occurred_at, c.action, c.actor_employee_id, c.changes
        FROM hr.employee_change_event AS c WHERE c.employee_id = e.employee_id
        ORDER BY c.occurred_at DESC, c.event_id DESC LIMIT 50
      ) AS h
      LEFT JOIN hr.employee AS a ON a.employee_id = h.actor_employee_id
    ), '[]'::jsonb),
    'historyTotal', (SELECT count(*) FROM hr.employee_change_event AS c WHERE c.employee_id = e.employee_id),
    'annualLeave', hr.annual_leave_balance(e.employee_id),
    -- With the 補休 overtime asked for here, which HR leaves out of the opening balance.
    'compLeave', hr.comp_leave_balance(e.employee_id) || jsonb_build_object('overtime', coalesce((
      SELECT jsonb_agg(jsonb_build_object('caseId', o.case_id::text, 'date', o.work_date, 'startsAt', o.starts_at,
        'endsAt', o.ends_at, 'status', c.status, 'minutes', CASE WHEN c.status = 'approved' THEN (
          SELECT (r.result->>'minutes')::integer FROM hr.overtime_results(o.employee_id, o.work_date, o.work_date, NULL) AS r
          WHERE r.case_id = o.case_id) END) ORDER BY o.starts_at DESC, o.case_id DESC)
      FROM hr.overtime_request AS o JOIN hr.approval_case AS c ON c.case_id = o.case_id
      WHERE o.employee_id = e.employee_id AND o.compensation = 'comp_leave' AND c.status IN ('submitted', 'approved')
    ), '[]'::jsonb))
  )
  FROM hr.employee AS e
  LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
  LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
  LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
  LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
  WHERE e.employee_id = p_employee
$function$
;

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
      hr.overtime_request, hr.overtime_correction, hr.annual_leave_opening, hr.comp_leave_opening,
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
  WHERE a.case_type = 'profile_change' AND CASE n.kind WHEN 'profile_change' THEN a.status = 'submitted'
    -- News of a 個人資料 request recent enough to be sent again.
    WHEN 'progress' THEN n.item->'details'->>'of' = 'profile_change'
      AND (n.item->'details'->>'at')::timestamptz > statement_timestamp() - interval '3 days'
    ELSE false END;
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
    'comp_leave_opening', (SELECT count(*) FROM hr.comp_leave_opening),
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
    hr.roster_approval_event, hr.roster_approval_dependency,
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

  RETURN jsonb_build_object('counts', row_counts);
END;
$function$
;

-- HR sets what a person had left, in whole 5 minutes. It replaces a made-up value and goes into the change history.
CREATE FUNCTION hr.employee_comp_leave_save(p_login bytea, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  operator_id integer;
  target_id integer;
  v_minutes integer;
  v_note text;
  before hr.comp_leave_opening%ROWTYPE;
  change jsonb;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'employee_maintenance') THEN
    RETURN jsonb_build_object('status', 403, 'error', '沒有使用「員工資料維護」的權限。');
  END IF;

  IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    OR NOT p_request ?& ARRAY['employeeId', 'minutes']
    OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_request) AS k(key) WHERE k.key NOT IN ('employeeId', 'minutes', 'note'))
    OR jsonb_typeof(p_request -> 'employeeId') IS DISTINCT FROM 'number'
    OR p_request ->> 'employeeId' !~ '^[1-9][0-9]{0,8}$'
    OR jsonb_typeof(p_request -> 'minutes') IS DISTINCT FROM 'number'
    OR jsonb_typeof(p_request -> 'note') NOT IN ('string', 'null')
  THEN
    RETURN jsonb_build_object('status', 400, 'error', '補休資料的格式有誤，請重新載入後再試。');
  END IF;
  target_id := (p_request ->> 'employeeId')::integer;
  IF NOT hr.employee_maintenance_reachable(operator_id, target_id) THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
  ELSIF target_id = operator_id AND NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '不能設定自己的補休起始餘額。');
  END IF;
  -- Whole 5 minutes from 0 to 2400 hours.
  IF p_request ->> 'minutes' !~ '^[0-9]{1,6}$' OR (p_request ->> 'minutes')::integer > 144000
    OR (p_request ->> 'minutes')::integer % 5 <> 0 THEN
    RETURN jsonb_build_object('status', 422, 'error', '請輸入 0 到 2400 小時、以 5 分鐘為單位的時數。');
  END IF;
  v_minutes := (p_request ->> 'minutes')::integer;
  v_note := nullif(btrim(p_request ->> 'note', blank), '');
  IF char_length(v_note) > 200 THEN
    RETURN jsonb_build_object('status', 422, 'error', '備註最多 200 字。');
  END IF;

  SELECT o.* INTO before FROM hr.comp_leave_opening AS o WHERE o.employee_id = target_id FOR UPDATE;
  INSERT INTO hr.comp_leave_opening(employee_id, minutes, is_test, set_at, set_by)
  VALUES (target_id, v_minutes, false, statement_timestamp(), operator_id)
  ON CONFLICT (employee_id) DO UPDATE SET minutes = excluded.minutes, is_test = false, set_at = excluded.set_at,
    set_by = excluded.set_by;

  change := jsonb_build_object('field', 'compLeaveOpening',
    'before', CASE WHEN before.employee_id IS NOT NULL THEN
      coalesce(nullif(concat_ws(' ', nullif(before.minutes / 60, 0) || ' 小時', nullif(before.minutes % 60, 0) || ' 分'), ''), '0 小時')
        || CASE WHEN before.is_test THEN '（測試值）' ELSE '' END END,
    'after', coalesce(nullif(concat_ws(' ', nullif(v_minutes / 60, 0) || ' 小時', nullif(v_minutes % 60, 0) || ' 分'), ''), '0 小時'));
  IF v_note IS NOT NULL THEN change := change || jsonb_build_object('note', v_note); END IF;
  PERFORM set_config('hr.employee_actor', operator_id::text, true);
  PERFORM hr.employee_change_add(target_id, 'updated', jsonb_build_array(change));
  PERFORM set_config('hr.employee_actor', '', true);
  RETURN jsonb_build_object('employee', hr.employee_maintenance_record(target_id));
END;
$function$
;

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.comp_leave_opening', 'FUNCTION hr.roster_planned_leave(integer, text, timestamptz)',
    'FUNCTION hr.comp_leave_balance(integer)', 'FUNCTION hr.employee_comp_leave_save(bytea, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.employee_comp_leave_save(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
