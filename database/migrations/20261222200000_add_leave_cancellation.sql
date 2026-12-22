SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 銷假: giving back an approved leave, all of it (全部銷假) or its later part (提前結束).
-- * hr.leave_cancellation is a case of its own on the leave's route. The leave stays in force until the last approval;
--   then its status becomes cancelled, or its end, minutes and shifts are cut down to what is kept. Hours, attendance,
--   rosters and 特休 all read the leave, so they follow. What the leave was before is kept with the 銷假.
-- * A 代班人 of a shift given back agrees first, and on approval their day goes back to what it was before 代班.
-- * leaveQuote and leaveSubmit with cancelCaseId ask for it, so they need no action of their own.
-- CREATE OR REPLACE keeps the owner and privileges of the functions replaced; no row is written.
ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check
  CHECK (case_type IN ('punch_correction', 'profile_change', 'leave', 'shift_swap', 'leave_cancel'));
ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_status_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_status_check
  CHECK (status IN ('submitted', 'approved', 'returned', 'rejected', 'withdrawn')
    OR status = 'cancelled' AND case_type = 'leave');
ALTER TABLE hr.email_notification DROP CONSTRAINT email_notification_kind_check;
ALTER TABLE hr.email_notification ADD CONSTRAINT email_notification_kind_check
  CHECK (kind IN ('punch_correction', 'leave', 'shift_swap', 'profile_change', 'roster_approve', 'roster_send',
    'leave_confirm', 'swap_confirm', 'leave_cancel', 'leave_cancel_confirm'));

-- ends_at is where the leave ends once this is approved, or null when all of it is given back; minutes is what comes
-- back. The before columns are the leave as it was when this was sent. covers lists the days of 代班人 to put back, in
-- the shape of hr.roster_case_changes: before is the shift they took over, after is their own day.
CREATE TABLE hr.leave_cancellation (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  leave_case_id bigint NOT NULL REFERENCES hr.leave_request(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  ends_at timestamptz,
  minutes integer NOT NULL CHECK (minutes >= 0),
  before_ends_at timestamptz NOT NULL,
  before_minutes integer NOT NULL CHECK (before_minutes >= 0),
  before_shifts jsonb NOT NULL CHECK (jsonb_typeof(before_shifts) = 'array'),
  covers jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(covers) = 'array'),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
  CHECK (ends_at < before_ends_at)
);
CREATE INDEX ix_leave_cancellation_leave ON hr.leave_cancellation(leave_case_id);
ALTER TABLE hr.leave_cancellation ENABLE ROW LEVEL SECURITY;

-- What giving back a leave changes when it is to end at p_ends (null: all of it), and the first thing that stops it.
-- p_case is null while it is being asked for, else the 銷假 as it was sent, which also works once it is closed.
CREATE FUNCTION hr.leave_cancel_plan(p_leave bigint, p_ends timestamptz, p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  l hr.leave_request%ROWTYPE;
  x hr.leave_cancellation%ROWTYPE;
  v_status text;
  v_before timestamptz;
  v_shifts jsonb;
  v_covers jsonb;
  v_from date;
  v_last date;
  v_quote jsonb;
  v_back jsonb;
  v_cover record;
  v_problem text;
BEGIN
  SELECT * INTO STRICT l FROM hr.leave_request WHERE case_id = p_leave;
  SELECT a.status INTO v_status FROM hr.approval_case AS a WHERE a.case_id = p_leave;
  IF p_case IS NOT NULL THEN
    SELECT * INTO STRICT x FROM hr.leave_cancellation WHERE case_id = p_case;
  END IF;
  v_before := coalesce(x.before_ends_at, l.ends_at);
  v_shifts := coalesce(x.before_shifts, l.shifts);
  v_from := CASE WHEN l.by_day THEN (coalesce(p_ends, l.starts_at) AT TIME ZONE 'Asia/Taipei')::date ELSE (
    SELECT min((s->>'date')::date) FROM jsonb_array_elements(v_shifts) AS s
    WHERE p_ends IS NULL OR (s->>'start')::timestamptz >= p_ends) END;
  v_covers := coalesce(x.covers, (
    SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'date', s.work_date, 'before', s.after_day,
      'after', s.before_day) ORDER BY s.work_date)
    FROM hr.leave_substitute AS s WHERE s.case_id = p_leave AND s.work_date >= v_from), '[]'::jsonb);
  IF l.by_day THEN
    -- The shifts of 長假 are those rostered now, not only those there were when it was sent.
    v_last := (v_before AT TIME ZONE 'Asia/Taipei')::date - 1;
    v_quote := hr.leave_day_quote(l.employee_id, v_from, v_last);
    v_back := v_quote->'shifts';
  ELSE
    SELECT coalesce(jsonb_agg(s ORDER BY s->>'date'), '[]'::jsonb) INTO v_back
    FROM jsonb_array_elements(v_shifts) AS s WHERE (s->>'date')::date >= v_from;
  END IF;

  IF v_status <> 'approved' OR l.ends_at <> v_before THEN
    v_problem := '原請假已變更，請重新申請銷假。';
  ELSIF p_case IS NULL AND v_from < today - 7 THEN
    v_problem := format('只能取消 %s 月 %s 日以後的請假。', to_char(today - 7, 'FMMM'), to_char(today - 7, 'FMDD'));
  END IF;
  IF v_problem IS NULL THEN
    FOR v_cover IN
      SELECT (c->>'employeeId')::integer AS person, (c->>'date')::date AS day, c->'before' AS taken, e.name
      FROM jsonb_array_elements(v_covers) AS c JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer
      ORDER BY c->>'date'
    LOOP
      v_problem := CASE
        WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_cover.taken->'segments') AS g
          WHERE (g->>'start')::timestamptz <= statement_timestamp()) THEN '已開始代班，不能銷假。'
        WHEN hr.roster_day_content(hr.roster_effective_day(v_cover.person, v_cover.day))
          IS DISTINCT FROM hr.roster_day_content(v_cover.taken) THEN '這天的班表已變更，不能銷假。'
        WHEN EXISTS (
          SELECT 1 FROM hr.leave_request AS o JOIN hr.approval_case AS a ON a.case_id = o.case_id
          CROSS JOIN jsonb_array_elements(v_cover.taken->'segments') AS g
          WHERE o.employee_id = v_cover.person AND a.status IN ('submitted', 'approved')
            AND hr.leave_taken(o, v_cover.day) && tstzrange((g->>'start')::timestamptz, (g->>'end')::timestamptz)
        ) THEN '這天已申請請假，不能銷假。'
        WHEN EXISTS (
          SELECT 1 FROM hr.punch_correction AS p JOIN hr.approval_case AS a ON a.case_id = p.case_id
          WHERE p.employee_id = v_cover.person AND p.work_date = v_cover.day AND a.status IN ('submitted', 'approved')
        ) THEN '這天已申請補打卡，不能銷假。'
        WHEN hr.roster_case_busy(ARRAY[v_cover.person], ARRAY[v_cover.day], p_case)
          THEN '這天有處理中的調班或代班，不能銷假。' END;
      IF v_problem IS NOT NULL THEN
        v_problem := format('%s 月 %s 日：代班人 %s %s', to_char(v_cover.day, 'FMMM'), to_char(v_cover.day, 'FMDD'),
          v_cover.name, v_problem);
        EXIT;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('from', v_from, 'shifts', v_back,
    'minutes', (SELECT coalesce(sum((s->>'minutes')::integer), 0) FROM jsonb_array_elements(v_back) AS s),
    'days', CASE WHEN l.by_day THEN v_last - v_from + 1 END,
    -- Days without an effective roster are rostered as usual once the leave is given back; a blank day on a roster
    -- already in force stays without a shift.
    'unrosteredDays', coalesce((v_quote->>'unrosteredDays')::integer, 0),
    'emptyDays', CASE WHEN l.by_day THEN (
      SELECT count(*) FROM generate_series(v_from::timestamp, v_last::timestamp, interval '1 day') AS g(day)
      WHERE hr.roster_effective_day(l.employee_id, g.day::date)->>'unscheduled' = 'true') ELSE 0 END,
    'covers', v_covers, 'problem', v_problem);
END;
$$;

-- Quotes 銷假 or sends it: cancelCaseId names the approved leave. lastDate, when only the later part is given back, is
-- the last day of 長假 that stays, or the date of the last shift that stays.
CREATE FUNCTION hr.leave_cancel_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  l hr.leave_request%ROWTYPE;
  v_leave bigint;
  v_kept date;
  v_ends timestamptz;
  v_plan jsonb;
  v_note text;
  v_previous bigint;
  v_person integer;
  v_case bigint;
BEGIN
  IF coalesce(p_request->>'cancelCaseId', '') !~ '^\d{1,18}$' THEN
    RETURN hr.roster_approval_error(400, '請檢查請假申請。');
  END IF;
  v_leave := (p_request->>'cancelCaseId')::bigint;
  IF p_request->>'action' = 'leaveSubmit' THEN
    v_note := nullif(btrim(p_request->>'reason', blank), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '銷假說明最多 200 字。'); END IF;
    IF p_request->>'previousCaseId' IS NOT NULL THEN
      IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request->>'previousCaseId')::bigint;
    END IF;
    -- The applicant and every 代班人 are locked as for leave, 調班 and 補打卡, everyone in id order; the leave is read
    -- after that, so an approval cannot change it in between.
    FOR v_person IN
      SELECT p_actor UNION SELECT s.employee_id FROM hr.leave_substitute AS s JOIN hr.leave_request AS o USING (case_id)
      WHERE s.case_id = v_leave AND o.employee_id = p_actor ORDER BY 1
    LOOP
      PERFORM pg_advisory_xact_lock(7101, v_person);
    END LOOP;
  END IF;
  SELECT * INTO l FROM hr.leave_request WHERE case_id = v_leave AND employee_id = p_actor;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404, '找不到這件請假申請。'); END IF;
  IF NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE case_id = v_leave AND status = 'approved') THEN
    RETURN hr.roster_approval_error(409, '只有已核准的請假可以銷假。');
  END IF;
  IF EXISTS (SELECT 1 FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
    WHERE x.leave_case_id = v_leave AND a.status = 'submitted') THEN
    RETURN hr.roster_approval_error(409, '這件請假已有處理中的銷假。');
  END IF;

  IF p_request->>'lastDate' IS NOT NULL THEN
    IF p_request->>'lastDate' !~ '^\d{4}-\d{2}-\d{2}$' THEN
      RETURN hr.roster_approval_error(422, '請檢查最後請假日。');
    END IF;
    v_kept := (p_request->>'lastDate')::date;
    IF l.by_day THEN
      IF v_kept < (l.starts_at AT TIME ZONE 'Asia/Taipei')::date
        OR v_kept >= (l.ends_at AT TIME ZONE 'Asia/Taipei')::date - 1 THEN
        RETURN hr.roster_approval_error(422, '最後請假日要在原請假期間內，並早於原結束日。');
      END IF;
      v_ends := (v_kept + 1)::timestamp AT TIME ZONE 'Asia/Taipei';
    ELSE
      SELECT (s->>'end')::timestamptz INTO v_ends FROM jsonb_array_elements(l.shifts) AS s
      WHERE (s->>'date')::date = v_kept
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS n WHERE (n->>'date')::date > v_kept);
      IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '請選擇最後請假的班次。'); END IF;
    END IF;
  END IF;

  v_plan := hr.leave_cancel_plan(v_leave, v_ends, NULL);
  IF p_request->>'action' = 'leaveQuote' THEN
    -- people: the 代班人 who have to agree, in the order they are asked.
    RETURN (v_plan - 'covers') || jsonb_build_object('changes', hr.roster_change_labels(v_plan->'covers'),
      'people', coalesce((
        SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
          ORDER BY f.first_day, e.employee_id)
        FROM (SELECT (c->>'employeeId')::integer AS person, min(c->>'date') AS first_day
          FROM jsonb_array_elements(v_plan->'covers') AS c GROUP BY 1) AS f
        JOIN hr.employee AS e ON e.employee_id = f.person AND e.employment_status = 'active'
        JOIN hr.department AS d ON d.department_id = e.department_id), '[]'::jsonb));
  END IF;
  IF v_plan->>'problem' IS NOT NULL THEN RETURN hr.roster_approval_error(422, v_plan->>'problem'); END IF;
  IF v_previous IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM hr.approval_case AS a JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
    WHERE a.case_id = v_previous AND a.employee_id = p_actor AND x.leave_case_id = v_leave AND a.status = 'returned'
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
  ) THEN
    RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
  END IF;

  -- A 代班人 who has left cannot agree and does not need to: their day is put back all the same.
  BEGIN
    v_case := hr.approval_case_open(p_actor, 'leave_cancel', v_previous, p_switch, ARRAY(
      SELECT e.employee_id FROM jsonb_array_elements(v_plan->'covers') AS c
      JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer AND e.employment_status = 'active'
      ORDER BY c->>'date'));
  EXCEPTION WHEN SQLSTATE 'P7101' THEN
    RETURN hr.roster_approval_error(422, SQLERRM);
  END;
  INSERT INTO hr.leave_cancellation(case_id, leave_case_id, employee_id, ends_at, minutes, before_ends_at,
    before_minutes, before_shifts, covers, reason)
  VALUES (v_case, v_leave, p_actor, v_ends, (v_plan->>'minutes')::integer, l.ends_at, l.minutes, l.shifts,
    v_plan->'covers', v_note);
  RETURN jsonb_build_object('caseId', v_case::text);
END;
$$;

-- Makes an approved 銷假 take effect. Anything that stops it raises P7104, which undoes the approval.
CREATE FUNCTION hr.leave_cancel_apply(p_case bigint, p_actor integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  x hr.leave_cancellation%ROWTYPE;
  v_plan jsonb;
  v_person integer;
BEGIN
  SELECT * INTO STRICT x FROM hr.leave_cancellation WHERE case_id = p_case;
  FOR v_person IN
    SELECT x.employee_id UNION SELECT (c->>'employeeId')::integer FROM jsonb_array_elements(x.covers) AS c ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7101, v_person);
  END LOOP;
  PERFORM 1 FROM hr.approval_case WHERE case_id = x.leave_case_id FOR UPDATE;
  v_plan := hr.leave_cancel_plan(x.leave_case_id, x.ends_at, p_case);
  IF v_plan->>'problem' IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = v_plan->>'problem';
  END IF;
  IF jsonb_array_length(x.covers) > 0 THEN PERFORM hr.roster_case_apply(p_case, p_actor, x.covers); END IF;
  UPDATE hr.leave_cancellation SET minutes = (v_plan->>'minutes')::integer WHERE case_id = p_case;
  IF x.ends_at IS NULL THEN
    UPDATE hr.approval_case SET status = 'cancelled' WHERE case_id = x.leave_case_id;
    RETURN;
  END IF;
  UPDATE hr.leave_request AS l SET ends_at = x.ends_at, shifts = k.shifts, minutes = k.minutes
  FROM (
    SELECT coalesce(jsonb_agg(s ORDER BY s->>'date'), '[]'::jsonb) AS shifts,
      coalesce(sum((s->>'minutes')::integer), 0)::integer AS minutes
    FROM jsonb_array_elements(x.before_shifts) AS s WHERE (s->>'date')::date < (v_plan->>'from')::date
  ) AS k
  WHERE l.case_id = x.leave_case_id;
  DELETE FROM hr.leave_substitute WHERE case_id = x.leave_case_id AND work_date >= (v_plan->>'from')::date;
END;
$$;

-- A 銷假 as a card in 主管簽核.
CREATE FUNCTION hr.leave_cancel_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('kind', 'cancel', 'caseId', a.case_id::text, 'applicant', e.name,
    'employeeNo', e.employee_no, 'unit', d.name, 'type', l.leave_type, 'byDay', l.by_day, 'startsAt', l.starts_at,
    'endsAt', x.ends_at, 'beforeEndsAt', x.before_ends_at, 'minutes', x.minutes,
    'days', CASE WHEN l.by_day THEN (x.before_ends_at AT TIME ZONE 'Asia/Taipei')::date
      - (coalesce(x.ends_at, l.starts_at) AT TIME ZONE 'Asia/Taipei')::date END,
    'substitute', (
      SELECT string_agg(n.name, '、' ORDER BY f.first_day, f.person)
      FROM (SELECT (c->>'employeeId')::integer AS person, min(c->>'date') AS first_day
        FROM jsonb_array_elements(x.covers) AS c GROUP BY 1) AS f
      JOIN hr.employee AS n ON n.employee_id = f.person),
    'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
  JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

-- One 銷假 for someone on it, or null. A 代班人 sees only their own days, not the type of the leave or the reason.
CREATE FUNCTION hr.leave_cancel_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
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
      CASE WHEN v.body->>'status' = 'submitted' THEN (b.balance->>'balanceMinutes')::integer + x.minutes END) END),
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
  WHERE x.case_id = p_case AND v.body IS NOT NULL
$$;

-- The days a case changes on rosters: also the 代班人 days a 銷假 puts back.
CREATE OR REPLACE FUNCTION hr.roster_case_changes(p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT coalesce(
    (SELECT hr.roster_swap_changes(w.days) FROM hr.shift_swap AS w WHERE w.case_id = p_case),
    (SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'date', s.work_date, 'before', s.before_day,
        'after', s.after_day) ORDER BY s.work_date)
      FROM hr.leave_substitute AS s WHERE s.case_id = p_case),
    (SELECT x.covers FROM hr.leave_cancellation AS x WHERE x.case_id = p_case),
    '[]'::jsonb)
$function$;

-- A day a pending 銷假 would put back takes no other 調班, 代班 or leave either.
CREATE OR REPLACE FUNCTION hr.roster_case_busy(p_employees integer[], p_dates date[], p_except bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id = w.case_id
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (w.employee_id = ANY(p_employees) OR w.target_employee_id = ANY(p_employees))
      AND (w.work_date = ANY(p_dates) OR w.target_date = ANY(p_dates))
  ) OR EXISTS (
    SELECT 1 FROM hr.leave_substitute AS s
    JOIN hr.leave_request AS l ON l.case_id = s.case_id
    JOIN hr.approval_case AS a ON a.case_id = s.case_id
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (l.employee_id = ANY(p_employees) OR s.employee_id = ANY(p_employees)) AND s.work_date = ANY(p_dates)
  ) OR EXISTS (
    SELECT 1 FROM hr.leave_cancellation AS x JOIN hr.approval_case AS a ON a.case_id = x.case_id
    CROSS JOIN jsonb_array_elements(x.covers) AS c
    WHERE a.status = 'submitted' AND a.case_id IS DISTINCT FROM p_except
      AND (x.employee_id = ANY(p_employees) OR (c->>'employeeId')::integer = ANY(p_employees))
      AND (c->>'date')::date = ANY(p_dates)
  )
$function$;

-- A 銷假 goes from the leave as it was to what is kept of it; the leave itself is left out of the hours now.
CREATE OR REPLACE FUNCTION hr.case_month_hours(p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH c AS (
    -- was is the leave before the case and becomes the one after it; starts_at and ends_at are the time it changes.
    SELECT a.employee_id AS applicant, a.status, coalesce(x.leave_case_id, a.case_id) AS leave_case,
      CASE WHEN x.case_id IS NULL OR l.by_day THEN coalesce(x.ends_at, l.starts_at) ELSE coalesce((
        SELECT min((s->>'start')::timestamptz) FROM jsonb_array_elements(x.before_shifts) AS s
        WHERE (s->>'start')::timestamptz >= x.ends_at), l.starts_at) END AS starts_at,
      coalesce(x.before_ends_at, l.ends_at) AS ends_at, l.by_day,
      CASE WHEN x.case_id IS NOT NULL
        THEN jsonb_populate_record(l, jsonb_build_object('ends_at', x.before_ends_at)) END AS was,
      CASE WHEN x.case_id IS NULL THEN l WHEN x.ends_at IS NOT NULL
        THEN jsonb_populate_record(l, jsonb_build_object('ends_at', x.ends_at)) END AS becomes,
      hr.roster_case_changes(a.case_id) AS changes
    FROM hr.approval_case AS a LEFT JOIN hr.leave_cancellation AS x ON x.case_id = a.case_id
    LEFT JOIN hr.leave_request AS l ON l.case_id = coalesce(x.leave_case_id, a.case_id)
    WHERE a.case_id = p_case
  ), moves AS (
    SELECT (x.item->>'employeeId')::integer AS employee_id, side.sign,
      tstzrange((g.segment->>'start')::timestamptz, (g.segment->>'end')::timestamptz) AS span
    FROM c
    CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    CROSS JOIN LATERAL (VALUES (-1, x.item->'before'), (1, x.item->'after')) AS side(sign, day)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN side.day->>'kind' = 'work' THEN side.day->'segments' ELSE '[]'::jsonb END) AS g(segment)
  ), months AS (
    SELECT c.applicant AS employee_id, m.month::date AS month
    FROM c CROSS JOIN LATERAL generate_series(date_trunc('month', c.starts_at AT TIME ZONE 'Asia/Taipei'),
      date_trunc('month', (c.ends_at - interval '1 microsecond') AT TIME ZONE 'Asia/Taipei'), interval '1 month') AS m(month)
    WHERE c.starts_at IS NOT NULL
      -- 長假 can reach months without a roster; only those with an effective one have hours to show.
      AND (NOT c.by_day OR EXISTS (
        SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
        WHERE d.employee_id = c.applicant AND v.status = 'effective' AND v.month_start = m.month::date))
    UNION
    SELECT (x.item->>'employeeId')::integer, date_trunc('month', (x.item->>'date')::date)::date
    FROM c CROSS JOIN jsonb_array_elements(c.changes) AS x(item)
    UNION
    SELECT mv.employee_id, date_trunc('month', edge.moment AT TIME ZONE 'Asia/Taipei')::date
    FROM moves AS mv CROSS JOIN LATERAL (VALUES (lower(mv.span)), (upper(mv.span) - interval '1 microsecond')) AS edge(moment)
  ), figures AS (
    SELECT m.employee_id, m.month,
      hr.employee_month_minutes(m.employee_id, m.month, (SELECT c.leave_case FROM c)) AS now,
      (SELECT round(coalesce(sum(mv.sign * extract(epoch FROM upper(cut.part) - lower(cut.part))), 0) / 60)
        FROM moves AS mv
        CROSS JOIN LATERAL (SELECT mv.span * tstzrange(m.month::timestamp AT TIME ZONE 'Asia/Taipei',
          (m.month + interval '1 month')::timestamp AT TIME ZONE 'Asia/Taipei') AS part) AS cut
        WHERE mv.employee_id = m.employee_id AND NOT isempty(cut.part))::integer AS change,
      t.was, t.becomes
    FROM months AS m
    CROSS JOIN LATERAL (
      SELECT round(coalesce(sum(extract(epoch FROM upper(o.was) - lower(o.was))) FILTER (WHERE NOT isempty(o.was)), 0)
          / 60)::integer AS was,
        round(coalesce(sum(extract(epoch FROM upper(o.becomes) - lower(o.becomes)))
          FILTER (WHERE NOT isempty(o.becomes)), 0) / 60)::integer AS becomes
      FROM c CROSS JOIN hr.employee_month_shifts(m.employee_id, m.month) AS s
      CROSS JOIN LATERAL (SELECT s.span * hr.leave_taken(c.was, s.work_date) AS was,
        s.span * hr.leave_taken(c.becomes, s.work_date) AS becomes) AS o
      WHERE m.employee_id = c.applicant AND c.starts_at IS NOT NULL
    ) AS t
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', f.employee_id, 'employee', e.name,
      'month', to_char(f.month, 'YYYY-MM'),
      'scheduledBefore', CASE WHEN c.status = 'approved' THEN n.work - f.change ELSE n.work END,
      'scheduledAfter', CASE WHEN c.status = 'approved' THEN n.work ELSE n.work + f.change END,
      'leaveBefore', n.leave + f.was, 'leaveAfter', n.leave + f.becomes)
    ORDER BY f.employee_id <> c.applicant, f.employee_id, f.month), '[]'::jsonb)
  FROM figures AS f
  CROSS JOIN c
  JOIN hr.employee AS e ON e.employee_id = f.employee_id
  CROSS JOIN LATERAL (SELECT (f.now->>'workMinutes')::integer AS work, (f.now->>'leaveMinutes')::integer AS leave) AS n
$function$;

-- 特休 used before the opening was set is already out of it, so giving such leave back later adds its minutes.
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
  ), totals AS (
    SELECT b.*,
      (SELECT coalesce(sum(g.minutes), 0)
        FROM hr.annual_leave_grants(b.employee_id, (b.set_at AT TIME ZONE 'Asia/Taipei')::date, b.today) AS g)
        AS granted,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'approved'
          AND a.closed_at > b.set_at) AS used,
      (SELECT coalesce(sum(x.minutes), 0)
        FROM hr.leave_cancellation AS x JOIN hr.approval_case AS c ON c.case_id = x.case_id
        JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.closed_at <= b.set_at
          AND c.status = 'approved' AND c.closed_at > b.set_at) AS returned,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'submitted') AS pending,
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
    'availableMinutes', t.opening + t.granted + t.returned - t.used - t.pending,
    'nextGrant', t.next_grant,
    'hireDate', t.hire_date)
  FROM totals AS t
$function$;

-- One leave request: also whether it can be given back, its 銷假 the viewer may open, and the end it first had.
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
  WHERE l.case_id = p_case AND v.body IS NOT NULL
$function$;

-- 主管簽核 with 銷假 beside 請假 and 調班; its last approval changes the leave.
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
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change', 'leave') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    v_kinds := CASE v_type WHEN 'leave' THEN ARRAY['leave', 'shift_swap', 'leave_cancel'] ELSE ARRAY[v_type] END;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE a.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          WHEN 'leave' THEN hr.leave_request_card(a.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(a.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id)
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
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = ANY(v_kinds) AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE r.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          WHEN 'leave' THEN hr.leave_request_card(r.case_id) WHEN 'shift_swap' THEN hr.shift_swap_card(r.case_id)
          WHEN 'leave_cancel' THEN hr.leave_cancel_card(r.case_id)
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
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件補打卡申請。'));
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
      -- shift), and a 銷假 changes its leave. 特休 is checked against the balance again: an opening balance lowered after the request was sent must
      -- not leave a negative balance. Either problem undoes the approval and the case stays open.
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
        RETURN outcome;
      EXCEPTION WHEN SQLSTATE 'P7103' OR SQLSTATE 'P7104' THEN
        RETURN hr.roster_approval_error(409, SQLERRM);
      END;
    END IF;
    IF v_type = 'punch_correction' THEN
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
$function$;

-- 調班 as before; a 代班人 also answers a 銷假 here.
CREATE OR REPLACE FUNCTION hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text := p_request->>'action';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  day_pattern constant text := '^\d{4}-\d{2}-\d{2}$';
  blank constant text := ' ' || chr(9) || chr(10) || chr(13) || chr(12288);
  v_date date;
  v_target_date date;
  v_target integer;
  v_mine jsonb;
  v_theirs jsonb;
  v_plan jsonb;
  v_problem text;
  v_note text;
  v_previous bigint;
  v_case bigint;
  v_position integer;
BEGIN
  IF operation IN ('swapPeople', 'swapDates', 'swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'date', '') !~ day_pattern THEN
      RETURN hr.roster_approval_error(422, '請檢查調班日期。');
    END IF;
    v_date := (p_request->>'date')::date;
  END IF;

  IF operation = 'swapPeople' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    -- Colleagues of the applicant's unit on an effective roster that month, without their rosters.
    RETURN jsonb_build_object('people', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'name', e.name, 'unit', d.name)
        ORDER BY e.employee_no)
      FROM (
        SELECT DISTINCT r.employee_id
        FROM hr.roster_day AS r JOIN hr.roster_version AS v ON v.version_id = r.version_id
        WHERE v.status = 'effective' AND v.month_start = date_trunc('month', v_date)::date
      ) AS r
      JOIN hr.employee AS e ON e.employee_id = r.employee_id
      JOIN hr.employee AS me ON me.employee_id = p_actor AND me.department_id = e.department_id
      JOIN hr.department AS d ON d.department_id = e.department_id
      WHERE e.employment_status = 'active' AND e.employee_id <> p_actor
    ), '[]'::jsonb));
  END IF;

  IF operation IN ('swapDates', 'swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'targetId', '') !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_target := (p_request->>'targetId')::integer;
    -- The page only offers the applicant's unit; one opened before that rule can still name someone else.
    IF EXISTS (
      SELECT 1 FROM hr.employee AS e JOIN hr.employee AS me ON me.employee_id = p_actor
      WHERE e.employee_id = v_target AND e.employment_status = 'active'
        AND e.department_id IS DISTINCT FROM me.department_id
    ) THEN
      RETURN hr.roster_approval_error(422, '只能和同單位的同仁調班，請重新整理後再選。');
    END IF;
  END IF;

  IF operation = 'swapDates' THEN
    IF v_date < today THEN RETURN hr.roster_approval_error(422, '調班日期不能早於今天。'); END IF;
    IF v_target = p_actor
      OR NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = v_target AND employment_status = 'active') THEN
      RETURN hr.roster_approval_error(422, '找不到可調班的在職同仁。');
    END IF;
    v_mine := hr.roster_effective_day(p_actor, v_date);
    v_theirs := hr.roster_effective_day(v_target, v_date);
    -- The same date when both work it; otherwise the colleague's work days, up to the end of the next month, that
    -- are the applicant's days off, while the colleague is off on the applicant's date.
    RETURN jsonb_build_object('mine', hr.roster_day_label(v_mine), 'dates', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', g.day::date, 'day', hr.roster_day_label(t.day)) ORDER BY g.day)
      FROM generate_series(today::timestamp, date_trunc('month', v_date) + interval '2 months' - interval '1 day',
        interval '1 day') AS g(day)
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(v_target, g.day::date) AS day) AS t
      CROSS JOIN LATERAL (SELECT hr.roster_effective_day(p_actor, g.day::date) AS day) AS m
      WHERE v_mine->>'kind' = 'work' AND t.day->>'kind' = 'work'
        AND (g.day::date = v_date OR (v_theirs->>'kind' = 'off' AND m.day->>'kind' = 'off'))
    ), '[]'::jsonb));
  END IF;

  IF operation IN ('swapQuote', 'swapSubmit') THEN
    IF coalesce(p_request->>'targetDate', '') !~ day_pattern THEN
      RETURN hr.roster_approval_error(422, '請檢查調班日期。');
    END IF;
    v_target_date := (p_request->>'targetDate')::date;
  END IF;

  IF operation = 'swapQuote' THEN
    v_plan := hr.shift_swap_plan(p_actor, v_date, v_target, v_target_date);
    v_problem := v_plan->>'problem';
    IF v_problem IS NULL
      AND hr.roster_case_busy(ARRAY[p_actor, v_target], ARRAY[v_date, v_target_date], NULL) THEN
      v_problem := '這天已有處理中的調班或代班。';
    END IF;
    RETURN jsonb_build_object('changes', hr.roster_change_labels(v_plan->'changes'), 'problem', v_problem);
  END IF;

  IF operation = 'swapSubmit' THEN
    v_note := nullif(btrim(p_request->>'reason', blank), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '調班說明最多 200 字。'); END IF;
    IF p_request->>'previousCaseId' IS NOT NULL THEN
      IF p_request->>'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request->>'previousCaseId')::bigint;
    END IF;
    -- Both people's requests are sent one at a time, in the same order everywhere, with their leave and 補打卡.
    PERFORM pg_advisory_xact_lock(7101, least(p_actor, v_target));
    PERFORM pg_advisory_xact_lock(7101, greatest(p_actor, v_target));
    v_plan := hr.shift_swap_plan(p_actor, v_date, v_target, v_target_date);
    IF v_plan->>'problem' IS NOT NULL THEN
      RETURN hr.roster_approval_error(422, v_plan->>'problem');
    END IF;
    IF hr.roster_case_busy(ARRAY[p_actor, v_target], ARRAY[v_date, v_target_date], NULL) THEN
      RETURN hr.roster_approval_error(409, '這天已有處理中的調班或代班。');
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.case_type = 'shift_swap' AND a.status = 'returned'
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)
    ) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    BEGIN
      v_case := hr.approval_case_open(p_actor, 'shift_swap', v_previous, p_switch, ARRAY[v_target]);
    EXCEPTION WHEN SQLSTATE 'P7101' THEN
      RETURN hr.roster_approval_error(422, SQLERRM);
    END;
    INSERT INTO hr.shift_swap(case_id, employee_id, work_date, target_employee_id, target_date, days, reason)
    VALUES (v_case, p_actor, v_date, v_target, v_target_date, v_plan->'days', v_note);
    RETURN jsonb_build_object('caseId', v_case::text);
  END IF;

  IF operation IN ('swapConfirm', 'swapDecline') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查待確認的申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    -- The colleague answers on their own confirming step; a leave can have one for each 代班人.
    SELECT s.position INTO v_position
    FROM hr.approval_case_step AS s JOIN hr.approval_case AS a ON a.case_id = s.case_id
    WHERE s.case_id = v_case AND s.action = 'confirm' AND s.employee_id = p_actor
      AND a.case_type IN ('leave', 'shift_swap', 'leave_cancel');
    IF NOT FOUND THEN
      RETURN hr.roster_approval_error(404, '找不到這件待確認的申請。');
    END IF;
    RETURN hr.approval_case_review(p_actor, v_case, CASE operation WHEN 'swapConfirm' THEN 'confirm' ELSE 'decline' END,
      v_position, p_request->>'reason', NULL, p_switch);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查調班操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422, '調班資料格式有誤。');
END;
$function$;

-- 請假 as before, with 銷假 among the requests, the confirmations and the cases it opens.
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
    'maternity', 'parental'];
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
      'annual', hr.annual_leave_balance(p_actor),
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
$function$;

-- Email: 銷假 waiting on a manager, or on a 代班人 whose shift is given back.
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
        WHEN 'leave_cancel' THEN '/approvals?type=leave&case=%s' ELSE '/leave?case=%s' END, c.case_id) AS path,
      -- What the cards of 主管簽核 show, without who and when; a colleague covering a shift sees only those shifts.
      coalesce(CASE c.kind
        WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
        WHEN 'profile_change' THEN hr.profile_change_card(c.case_id)
        WHEN 'leave' THEN hr.leave_request_card(c.case_id)
        WHEN 'leave_cancel' THEN hr.leave_cancel_card(c.case_id)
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

-- The home page also counts a returned 銷假 while the leave can still be given back.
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

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.leave_cancellation',
    'FUNCTION hr.leave_cancel_plan(bigint, timestamptz, bigint)',
    'FUNCTION hr.leave_cancel_request(integer, jsonb, bigint)',
    'FUNCTION hr.leave_cancel_apply(bigint, integer)',
    'FUNCTION hr.leave_cancel_card(bigint)',
    'FUNCTION hr.leave_cancel_detail(integer, bigint)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
END;
$permissions$;

RESET ROLE;
