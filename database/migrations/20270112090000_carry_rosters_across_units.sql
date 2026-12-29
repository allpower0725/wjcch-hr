SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Someone who changes unit keeps the days their former unit has in force until the new one plans them.
-- * 全單位排班, 主管簽核 and 班表編輯 are told those days, named by unit; they count for the person, never for the new unit's headcount.
-- * The new unit's day takes the place of the former unit's once in force: they no longer overlap, and it stays when the former unit's
--   roster is sent again. 特休假 and 補休假 replaced this way count as back; a day with a 請假申請 still waits for 銷假.
-- * A roster the former unit never got approved does not hold up the new unit's, nor does a draft left there a 調班 or 代班.
-- * No row is written.

-- The newest day in force another unit has planned for each person and date, as hr.roster_member_snapshot tells it, with that unit's name.
-- in_force: it decides the day, no newer roster of p_unit having one. The rest decides again once p_unit's day is taken off.
CREATE FUNCTION hr.roster_days_elsewhere(p_unit integer, p_employees integer[], p_from date, p_to date)
 RETURNS TABLE(employee_id integer, work_date date, in_force boolean, day jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH newest AS (
    SELECT DISTINCT ON (d.employee_id, d.work_date) d.employee_id, d.work_date, v.version_id, v.department_id, v.effective_at
    FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = ANY(p_employees) AND d.work_date BETWEEN p_from AND p_to AND v.status = 'effective' AND v.department_id <> p_unit
    ORDER BY d.employee_id, d.work_date, v.effective_at DESC, v.version_id DESC
  ), rosters AS (
    SELECT DISTINCT n.version_id, n.department_id, n.employee_id FROM newest AS n
  )
  SELECT n.employee_id, n.work_date, NOT EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
      WHERE d.employee_id = n.employee_id AND d.work_date = n.work_date AND v.status = 'effective' AND v.department_id = p_unit
        AND (v.effective_at, v.version_id) > (n.effective_at, n.version_id)),
    s.day || jsonb_build_object('unit', u.name)
  FROM rosters AS r JOIN hr.department AS u ON u.department_id = r.department_id
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(r.version_id, r.employee_id)) AS s(day)
  JOIN newest AS n ON n.version_id = r.version_id AND n.employee_id = r.employee_id AND n.work_date = (s.day->>'date')::date
$function$
;
REVOKE ALL ON FUNCTION hr.roster_days_elsewhere(integer, integer[], date, date) FROM PUBLIC;

-- The shifts of a roster that overlap another the same person has: in it, in the rosters of their own unit still on their way, or in
-- force. A day in force that this roster or a newer one takes the place of is none, nor is anything a former unit never sent.
CREATE FUNCTION hr.roster_version_overlaps(p_version bigint, p_employee integer)
 RETURNS TABLE(employee_id integer, work_date date, other_date date)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT DISTINCT d.employee_id, d.work_date, other.work_date
  FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
  JOIN hr.employee AS e ON e.employee_id = d.employee_id
  CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
  JOIN hr.roster_day AS other ON other.employee_id = d.employee_id AND other.work_date BETWEEN d.work_date - 1 AND d.work_date + 1
  JOIN hr.roster_version AS ov ON ov.version_id = other.version_id
  CROSS JOIN LATERAL hr.roster_day_segments(other) AS os
  WHERE v.version_id = p_version AND (p_employee IS NULL OR d.employee_id = p_employee)
    AND (ov.status = 'effective' OR ov.status IN ('draft', 'submitted') AND ov.department_id = e.department_id)
    AND (other.version_id <> d.version_id OR (s.roster_day_id, s.segment_no) <> (os.roster_day_id, os.segment_no))
    AND NOT (ov.status = 'effective' AND ov.version_id <> v.version_id AND (
      (ov.department_id = v.department_id AND ov.month_start = v.month_start)
      OR EXISTS (SELECT 1 FROM hr.roster_day AS own
        WHERE own.version_id = v.version_id AND own.employee_id = d.employee_id AND own.work_date = other.work_date)
      OR EXISTS (SELECT 1 FROM hr.roster_day AS n JOIN hr.roster_version AS nv ON nv.version_id = n.version_id
        WHERE n.employee_id = other.employee_id AND n.work_date = other.work_date AND nv.status = 'effective'
          AND (nv.department_id, nv.month_start) <> (v.department_id, v.month_start)
          AND (nv.effective_at, nv.version_id) > (ov.effective_at, ov.version_id))))
    AND hr.roster_paid_ranges(d.shift_code, d.work_date, s.starts_at, s.ends_at)
      && hr.roster_paid_ranges(other.shift_code, other.work_date, os.starts_at, os.ends_at)
$function$
;
REVOKE ALL ON FUNCTION hr.roster_version_overlaps(bigint, integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION hr.roster_unit_sheet(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_month text := to_char(p_month, 'YYYY-MM');
  v_ids integer[];
  v_key text;
  v_plan hr.roster_unit_plan%ROWTYPE;
  v_order integer[];
  v_people jsonb;
  v_days jsonb;
  v_previous jsonb;
  v_before jsonb;
  v_elsewhere jsonb;
  v_asked jsonb;
  v_route jsonb;
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT array_agg(s.employee_id ORDER BY s.employee_id), min(s.base_key) INTO v_ids, v_key
  FROM hr.roster_unit_sheet_days(p_unit, p_month) AS s;
  SELECT p.* INTO v_plan FROM hr.roster_unit_plan AS p WHERE p.department_id = p_unit AND p.month_start = p_month;
  SELECT o.employee_ids INTO v_order FROM hr.roster_unit_order AS o WHERE o.department_id = p_unit;

  WITH elsewhere AS MATERIALIZED (
    SELECT x.* FROM hr.roster_days_elsewhere(p_unit, v_ids, p_month, (p_month + interval '1 month')::date - 1) AS x
  ), base AS (
    -- A day of the roster in force that another unit has planned anew since is no longer this unit's.
    SELECT s.*, CASE WHEN s.version_id IS NULL THEN '[]'::jsonb
      WHEN s.source = 'effective' AND EXISTS (SELECT 1 FROM elsewhere AS x WHERE x.employee_id = s.employee_id AND x.in_force) THEN (
        SELECT coalesce(jsonb_agg(own.day ORDER BY own.day->>'date'), '[]'::jsonb)
        FROM jsonb_array_elements(hr.roster_member_snapshot(s.version_id, s.employee_id)) AS own(day)
        WHERE NOT EXISTS (SELECT 1 FROM elsewhere AS x WHERE x.employee_id = s.employee_id AND x.in_force AND x.work_date = (own.day->>'date')::date))
      ELSE hr.roster_member_snapshot(s.version_id, s.employee_id) END AS days
    FROM hr.roster_unit_sheet_days(p_unit, p_month) AS s
  ), force AS (
    SELECT v.version_id FROM hr.roster_version AS v
    WHERE v.department_id = p_unit AND v.month_start = p_month AND v.status = 'effective'
  ), counted AS (
    -- The days of 特休假 and 補休假 the balances have taken off for this month already, given back so that the sheet can take
    -- off what it shows: the roster in force, the one it starts from, a draft nobody sent, and what another unit has in force.
    SELECT d.employee_id, d.code, count(DISTINCT d.work_date) AS days
    FROM (
      SELECT b.employee_id, d.work_date, d.shift_code AS code
      FROM base AS b JOIN hr.roster_day AS d ON d.employee_id = b.employee_id AND d.day_kind = 'off'
      JOIN hr.roster_version AS v ON v.version_id = d.version_id AND v.department_id = p_unit AND v.month_start = p_month
      WHERE v.status = 'effective' AND NOT EXISTS (
          SELECT 1 FROM elsewhere AS x WHERE x.employee_id = d.employee_id AND x.work_date = d.work_date AND x.in_force)
        OR v.version_id = b.version_id AND v.status <> 'effective' OR (v.status = 'draft' AND b.source = 'none'
        AND p_month >= date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date)
      UNION ALL SELECT x.employee_id, x.work_date, x.day->>'code' FROM elsewhere AS x WHERE x.in_force
    ) AS d
    WHERE d.code IN ('AL', 'CL') AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = d.employee_id AND l.by_day AND a.status = 'approved' AND NOT isempty(hr.leave_taken(l, d.work_date)))
    GROUP BY d.employee_id, d.code
  ), listed AS (
    SELECT b.employee_id, jsonb_strip_nulls(jsonb_build_object('employeeId', b.employee_id, 'employeeNo', e.employee_no,
      'name', e.name, 'jobTitle', t.name, 'source', b.source, 'key', b.content_key,
      'status', CASE WHEN b.source = 'none' THEN m.status END, 'returnReason', CASE WHEN b.source = 'none' THEN m.reason END,
      'annualLeave', jsonb_build_object('set', al.body->'set', 'openMinutes', (al.body->>'availableMinutes')::integer
        + 480 * coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id = b.employee_id AND c.code = 'AL'), 0)),
      'compLeave', jsonb_build_object('set', cl.body->'set', 'openMinutes', (cl.body->>'availableMinutes')::integer
        + 480 * coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id = b.employee_id AND c.code = 'CL'), 0)),
      -- A roster taken back or returned is older than a 調班 or 代班 approved since; one kept here than what was sent since.
      'notice', CASE
        WHEN v_plan.base_key->>(b.employee_id::text) IS DISTINCT FROM b.content_key AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_plan.changes) AS c WHERE (c->>'employeeId')::integer = b.employee_id) THEN 'updated'
        WHEN b.source = 'case' AND EXISTS (
          SELECT 1 FROM hr.roster_version AS own JOIN hr.roster_version AS since ON since.department_id = own.department_id
            AND since.month_start = own.month_start AND since.version_no > own.version_no AND since.source_case_id IS NOT NULL
          JOIN hr.roster_version AS before ON before.version_id = (
            SELECT q.version_id FROM hr.roster_version AS q WHERE q.department_id = own.department_id
              AND q.month_start = own.month_start AND q.version_no < since.version_no AND q.effective_at IS NOT NULL
            ORDER BY q.version_no DESC LIMIT 1)
          WHERE own.version_id = b.version_id AND hr.roster_member_snapshot(since.version_id, b.employee_id)
            IS DISTINCT FROM hr.roster_member_snapshot(before.version_id, b.employee_id)) THEN 'swapped' END
    )) AS person, row_number() OVER (ORDER BY array_position(v_order, b.employee_id), e.employee_no) AS place
    FROM base AS b JOIN hr.employee AS e ON e.employee_id = b.employee_id
    LEFT JOIN hr.job_title AS t ON t.job_title_id = e.job_title_id
    LEFT JOIN hr.roster_packet_members(p_unit, p_month, true) AS m ON m.employee_id = b.employee_id
    CROSS JOIN LATERAL (SELECT hr.annual_leave_balance(b.employee_id) AS body) AS al
    CROSS JOIN LATERAL (SELECT hr.comp_leave_balance(b.employee_id) AS body) AS cl
  )
  SELECT coalesce((SELECT jsonb_agg(l.person ORDER BY l.place) FROM listed AS l), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(day ORDER BY day->>'date', b.employee_id) FROM base AS b
      CROSS JOIN LATERAL jsonb_array_elements(b.days) AS day), '[]'::jsonb),
    -- What a case returned or taken back would change in the roster in force.
    coalesce((SELECT jsonb_agg(day ORDER BY day->>'date', b.employee_id) FROM base AS b CROSS JOIN force AS f
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(f.version_id, b.employee_id)) AS day
      WHERE b.source = 'case' AND NOT EXISTS (SELECT 1 FROM hr.roster_version AS v
        WHERE v.version_id = b.version_id AND v.status = 'submitted')), '[]'::jsonb),
    -- Shifts in force that 請假 was asked for on.
    coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('employeeId', b.employee_id, 'date', s->>'date')
        || CASE WHEN d.duty_version_id IS NOT NULL AND s->>'whole' = 'true' THEN CASE WHEN NOT EXISTS (
          SELECT 1 FROM hr.leave_substitute AS c WHERE c.case_id = l.case_id AND c.work_date = d.work_date AND c.after_day ? 'duty')
          THEN '{"duty":"open"}'::jsonb WHEN a.status = 'approved' THEN '{"duty":"covered"}'::jsonb ELSE '{}'::jsonb END ELSE '{}'::jsonb END)
      FROM base AS b JOIN hr.leave_request AS l ON l.employee_id = b.employee_id AND NOT l.by_day
      JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
      CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
      JOIN force AS f ON true
      JOIN hr.roster_day AS d ON d.version_id = f.version_id AND d.employee_id = b.employee_id AND d.work_date = (s->>'date')::date
      WHERE NOT EXISTS (SELECT 1 FROM elsewhere AS x WHERE x.employee_id = d.employee_id AND x.work_date = d.work_date AND x.in_force)), '[]'::jsonb)
    -- And on those another unit has in force; their 值班 is for that unit to hand on.
    || coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('employeeId', x.employee_id, 'date', s->>'date'))
      FROM elsewhere AS x JOIN hr.leave_request AS l ON l.employee_id = x.employee_id AND NOT l.by_day
      JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
      CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
      WHERE x.in_force AND (s->>'date')::date = x.work_date), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(x.day || jsonb_build_object('effective', x.in_force) ORDER BY x.work_date, x.employee_id) FROM elsewhere AS x), '[]'::jsonb)
  INTO v_people, v_days, v_previous, v_asked, v_elsewhere;

  -- The last day of the month before: a night shift then still staffs the first.
  SELECT coalesce(jsonb_agg(day ORDER BY p.id), '[]'::jsonb) INTO v_before
  FROM hr.roster_version AS v CROSS JOIN unnest(v_ids) AS p(id)
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id, p.id)) AS day
  WHERE v.department_id = p_unit AND v.month_start = (p_month - interval '1 month')::date AND v.status = 'effective'
    AND (day->>'date')::date = p_month - 1
    AND NOT EXISTS (SELECT 1 FROM hr.roster_days_elsewhere(p_unit, ARRAY[p.id], p_month - 1, p_month - 1) AS x WHERE x.in_force);
  -- One worked elsewhere staffs nothing here, but its rest counts.
  SELECT v_before || coalesce(jsonb_agg(x.day ORDER BY x.employee_id), '[]'::jsonb) INTO v_before
  FROM hr.roster_days_elsewhere(p_unit, v_ids, p_month - 1, p_month - 1) AS x WHERE x.in_force;

  SELECT coalesce(jsonb_agg(jsonb_build_object('employee', e.name, 'title', t.name, 'units', (
      SELECT jsonb_agg(d.name ORDER BY u.ordinality) FROM unnest(s.units) WITH ORDINALITY AS u(id, ordinality)
      JOIN hr.department AS d ON d.department_id = u.id), 'hospital', s.hospital) ORDER BY s.place), '[]'::jsonb) INTO v_route
  FROM (SELECT hr.roster_packet_owner(p_unit, 0) AS id) AS owner
  CROSS JOIN LATERAL hr.approval_resolve_route(p_unit, p_actor, owner.id, 'roster') AS r
  CROSS JOIN LATERAL (
    SELECT (step->>'employee_id')::integer AS person, ARRAY(SELECT x::integer FROM jsonb_array_elements_text(step->'department_ids') AS x)
      AS units, false AS hospital, ordinality AS place
    FROM jsonb_array_elements(r.lower_steps) WITH ORDINALITY AS lower(step, ordinality) WHERE owner.id <> 1
    UNION ALL SELECT r.hospital_person, ARRAY[1], true, 1000 WHERE owner.id <> 1 AND r.hospital_person IS DISTINCT FROM p_actor
  ) AS s
  LEFT JOIN hr.employee AS e ON e.employee_id = s.person LEFT JOIN hr.job_title AS t ON t.job_title_id = e.job_title_id;

  RETURN jsonb_build_object(
    'unit', (SELECT jsonb_build_object('id', d.department_id, 'name', d.name, 'label', hr.roster_review_unit_label(d.department_id))
      FROM hr.department AS d WHERE d.department_id = p_unit),
    'month', v_month, 'baseKey', v_key, 'people', v_people, 'days', v_days, 'elsewhere', v_elsewhere, 'previous', v_previous, 'before', v_before, 'leaveDays', v_asked,
    -- Whom approved leave takes off a whole shift, from the last day of the month before.
    'wholeLeaveDays', (SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', w.employee_id, 'date', w.work_date)
      ORDER BY w.work_date, w.employee_id), '[]'::jsonb)
      FROM hr.whole_leave_days(v_ids, p_month - 1, (p_month + interval '1 month')::date - 1) AS w),
    'longLeaves', hr.long_leaves(v_ids, p_month, (p_month + interval '1 month')::date - 1, true),
    'shifts', hr.roster_shift_options(p_unit),
    -- What the reminders go by; a month that is over has none.
    'rules', CASE WHEN p_month >= date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date THEN hr.roster_sheet_rules(p_unit, p_month, v_ids) END,
    'plan', CASE WHEN v_plan.department_id IS NOT NULL THEN jsonb_build_object('revision', v_plan.revision, 'changes', v_plan.changes,
      'updatedAt', v_plan.updated_at, 'updatedBy', (SELECT e.name FROM hr.employee AS e WHERE e.employee_id = v_plan.updated_by_employee_id)) END,
    -- The unit's newest case, and how many were sent.
    'version', (SELECT jsonb_build_object('caseId', a.case_id::text, 'status', v.status, 'sent', count(*) OVER (),
        'submittedAt', a.submitted_at, 'submittedBy', e.name,
        'waitingFor', CASE WHEN v.status = 'submitted' THEN (
          SELECT p.name FROM hr.roster_approval_step AS s JOIN hr.employee AS p ON p.employee_id = s.employee_id
          WHERE s.case_id = a.case_id AND s.status = 'waiting' ORDER BY s.position LIMIT 1) END,
        'returned', CASE WHEN v.status = 'returned' THEN (
          SELECT jsonb_build_object('by', p.name, 'reason', ev.reason, 'at', ev.created_at)
          FROM hr.roster_approval_event AS ev JOIN hr.employee AS p ON p.employee_id = ev.actor_id
          WHERE ev.case_id = a.case_id AND ev.action = 'return' ORDER BY ev.event_id DESC LIMIT 1) END)
      FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v ON v.version_id = a.version_id
      JOIN hr.employee AS e ON e.employee_id = a.submitted_by
      WHERE v.department_id = p_unit AND v.month_start = p_month AND a.workflow_mode = 'unit'
      ORDER BY v.version_no DESC LIMIT 1),
    'effective', EXISTS (SELECT 1 FROM hr.roster_version AS v
      WHERE v.department_id = p_unit AND v.month_start = p_month AND v.status = 'effective'),
    'stage', hr.roster_unit_stage(p_actor, p_unit, p_month), 'route', v_route);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_review_month(p_actor integer, p_unit integer, p_month date, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  selected record;
  stage jsonb;
  members jsonb;
  days jsonb;
  source_case bigint;
  case_status text;
  legacy_version bigint;
  unit_case boolean:=false;
  before_version bigint;
  changes jsonb;
  month_before jsonb;
  duty_leave jsonb;
  others jsonb;
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN stage:=hr.roster_unit_stage(p_actor,p_unit,p_month); END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id,NULL::bigint AS case_id INTO selected
    FROM hr.department AS d JOIN hr.roster_review_case_units(p_case) AS u ON u.unit_id=d.department_id
    JOIN hr.roster_approval_case AS a ON a.case_id=p_case JOIN hr.roster_version AS v USING(version_id)
    WHERE d.department_id=p_unit AND v.month_start=p_month AND hr.roster_review_case_access(p_actor,p_case);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆案件的單位班表。'); END IF;
    source_case:=p_case;
  END IF;

  IF source_case IS NOT NULL THEN
    SELECT v.status,CASE WHEN a.workflow_mode='legacy' THEN v.version_id END,a.workflow_mode='unit'
    INTO case_status,legacy_version,unit_case
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=source_case;
  END IF;

  -- The roster in force that this one would change, or did.
  SELECT v.version_id INTO before_version FROM hr.roster_version AS v
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.effective_at IS NOT NULL AND v.version_no<coalesce((
    SELECT own.version_no FROM hr.roster_approval_case AS a JOIN hr.roster_version AS own USING(version_id)
    WHERE a.case_id=source_case AND own.department_id=p_unit),2147483647)
  ORDER BY v.version_no DESC LIMIT 1;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), sheet AS (
    SELECT s.* FROM hr.roster_unit_sheet_days(p_unit,p_month) AS s WHERE source_case IS NULL
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,coalesce(s.submission_id,m.submission_id) AS submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(coalesce(s.version_id,m.version_id),e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    LEFT JOIN sheet AS s ON s.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  ), elsewhere AS MATERIALIZED (
    -- What another unit has in force for the people of this one, which counts where this roster has nothing.
    SELECT x.* FROM hr.roster_days_elsewhere(p_unit,ARRAY(SELECT r.employee_id FROM roster AS r JOIN hr.employee AS e USING(employee_id)
      WHERE e.department_id=p_unit),p_month,(p_month+interval '1 month')::date-1) AS x
  ), counted AS (
    -- The days of 特休假 and 補休假 the balances have taken off for this month already, as hr.roster_planned_leave counts them,
    -- given back so that the page can take off the days it shows, also those of a case the roster in force differs from.
    SELECT d.employee_id,d.code,count(DISTINCT d.work_date) AS days
    FROM (SELECT r.employee_id,d.work_date,d.shift_code AS code
    FROM roster AS r JOIN hr.employee AS e USING(employee_id)
    JOIN hr.roster_day AS d ON d.employee_id=r.employee_id AND d.day_kind='off' AND d.shift_code IN ('AL','CL')
    JOIN hr.roster_version AS v ON v.version_id=d.version_id AND v.department_id=p_unit AND v.month_start=p_month
    WHERE (v.status IN ('effective','submitted')
        OR (v.status='draft' AND e.department_id=p_unit
          AND p_month>=date_trunc('month',statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date)
        OR (v.status IN ('draft','returned','withdrawn') AND EXISTS (SELECT 1 FROM hr.roster_member_submission AS m
          WHERE m.version_id=v.version_id AND m.employee_id=r.employee_id AND m.status='submitted')))
      AND NOT (v.status='draft' AND EXISTS (
        SELECT 1 FROM hr.roster_version AS f JOIN hr.roster_day AS own ON own.version_id=f.version_id
        WHERE f.department_id=p_unit AND f.month_start=p_month AND f.status='effective' AND own.employee_id=r.employee_id))
    UNION ALL SELECT x.employee_id,x.work_date,x.day->>'code' FROM elsewhere AS x WHERE x.in_force AND x.day->>'code' IN ('AL','CL')
    ) AS d
    WHERE NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
        WHERE l.employee_id=d.employee_id AND l.by_day AND a.status='approved' AND NOT isempty(hr.leave_taken(l,d.work_date)))
    GROUP BY d.employee_id,d.code
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
        JOIN hr.roster_version AS v USING(version_id) WHERE link.submission_id=r.submission_id AND v.status IN ('submitted','effective','superseded'))
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END,
    'annualLeave',jsonb_build_object('set',al.body->'set','openMinutes',(al.body->>'availableMinutes')::integer
      +480*coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id=r.employee_id AND c.code='AL'),0)),
    'compLeave',jsonb_build_object('set',cl.body->'set','openMinutes',(cl.body->>'availableMinutes')::integer
      +480*coalesce((SELECT c.days FROM counted AS c WHERE c.employee_id=r.employee_id AND c.code='CL'),0))
  )) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o WHERE o.department_id=p_unit),r.employee_id),
    r.employee_no,r.employee_id) FROM roster AS r
    CROSS JOIN LATERAL (SELECT hr.annual_leave_balance(r.employee_id) AS body) AS al
    CROSS JOIN LATERAL (SELECT hr.comp_leave_balance(r.employee_id) AS body) AS cl),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]'),
  -- The days that differ from it, for people it has.
  coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId',r.employee_id,'date',c.date,'before',c.before,'after',c.after)
      ORDER BY c.date,r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL (SELECT hr.roster_member_snapshot(before_version,r.employee_id) AS days) AS old
    CROSS JOIN LATERAL (
      SELECT coalesce(o.day->>'date',n.day->>'date') AS date,o.day AS before,n.day AS after
      FROM jsonb_array_elements(old.days) AS o(day) FULL JOIN jsonb_array_elements(r.snapshot) AS n(day) ON o.day->>'date'=n.day->>'date'
      WHERE o.day-'shiftId' IS DISTINCT FROM n.day-'shiftId'
    ) AS c
    WHERE old.days<>'[]' AND coalesce(r.snapshot,'[]')<>'[]'),'[]'),
  coalesce((SELECT jsonb_agg(x.day||jsonb_build_object('effective',x.in_force) ORDER BY x.work_date,x.employee_id) FROM elsewhere AS x),'[]') INTO members,days,changes,others;

  -- The last day of the month before: a night shift then still staffs the first.
  SELECT coalesce(jsonb_agg(day ORDER BY (m->>'employeeId')::integer),'[]') INTO month_before
  FROM hr.roster_version AS v CROSS JOIN jsonb_array_elements(members) AS m
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id,(m->>'employeeId')::integer)) AS day
  WHERE v.department_id=p_unit AND v.month_start=(p_month-interval '1 month')::date AND v.status='effective'
    AND (day->>'date')::date=p_month-1
    AND NOT EXISTS (SELECT 1 FROM hr.roster_days_elsewhere(p_unit,ARRAY[(m->>'employeeId')::integer],p_month-1,p_month-1) AS x WHERE x.in_force);
  -- One worked elsewhere staffs nothing here, but its rest counts.
  SELECT month_before||coalesce(jsonb_agg(x.day ORDER BY x.employee_id),'[]') INTO month_before
  FROM hr.roster_days_elsewhere(p_unit,ARRAY(SELECT e.employee_id FROM jsonb_array_elements(members) AS m
    JOIN hr.employee AS e ON e.employee_id=(m->>'employeeId')::integer AND e.department_id=p_unit),p_month-1,p_month-1) AS x WHERE x.in_force;

  -- 值班 on a shift in force that is wholly on leave: a 代班人 has it (covered) or nobody yet (open).
  SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('employeeId',d.employee_id,'date',s->>'date',
    'duty',CASE WHEN c.taken THEN 'covered' ELSE 'open' END)),'[]') INTO duty_leave
  FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id=v.version_id AND d.duty_version_id IS NOT NULL
  JOIN hr.leave_request AS l ON l.employee_id=d.employee_id AND NOT l.by_day
  JOIN hr.approval_case AS a ON a.case_id=l.case_id AND a.status IN ('submitted','approved')
  JOIN LATERAL jsonb_array_elements(l.shifts) AS s ON (s->>'date')::date=d.work_date AND s->>'whole'='true'
  CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM hr.leave_substitute AS b
    WHERE b.case_id=l.case_id AND b.work_date=d.work_date AND b.after_day ? 'duty') AS taken) AS c
  WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='effective' AND (NOT c.taken OR a.status='approved')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(members) AS m WHERE (m->>'employeeId')::integer=d.employee_id);

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'elsewhere',others,'changes',changes,'before',month_before,'leaveDays',duty_leave,
    -- Whom approved leave takes off a whole shift, from the last day of the month before.
    'wholeLeaveDays',(SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId',w.employee_id,'date',w.work_date)
      ORDER BY w.work_date,w.employee_id),'[]')
      FROM hr.whole_leave_days(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
        p_month-1,(p_month+interval '1 month')::date-1) AS w),
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),
    -- What the reminders go by; a month that is over has none.
    'rules',CASE WHEN p_month>=date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date THEN hr.roster_sheet_rules(p_unit,p_month,
      ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m)) END,'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_workspace_draft(p_unit integer, p_month date, p_people jsonb)
 RETURNS TABLE(revision integer, days jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH versions AS (
    SELECT v.version_id,v.month_start,v.status FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.status IN ('draft','submitted','effective','returned','withdrawn')
      AND v.month_start BETWEEN (p_month-interval '1 month')::date AND (p_month+interval '1 month')::date
  ), selected AS (
    SELECT DISTINCT ON (v.month_start,d.employee_id) v.version_id,d.employee_id,v.status
    FROM versions AS v JOIN hr.roster_day AS d USING(version_id)
    JOIN jsonb_array_elements(p_people) AS p(person) ON d.employee_id=(p.person->>'employeeId')::integer
    -- A case returned or taken back still shows its people what it has for them.
    WHERE v.status NOT IN ('returned','withdrawn') OR EXISTS (SELECT 1 FROM hr.roster_member_submission AS m
      WHERE m.version_id=v.version_id AND m.employee_id=d.employee_id AND m.status='submitted')
    ORDER BY v.month_start,d.employee_id,CASE v.status WHEN 'effective' THEN 0 WHEN 'submitted' THEN 1 WHEN 'draft' THEN 3 ELSE 2 END
  ), elsewhere AS (
    -- What another unit has in force, where this one has nothing newer.
    SELECT x.employee_id,x.work_date,x.in_force,x.day FROM hr.roster_days_elsewhere(p_unit,
      ARRAY(SELECT (p.person->>'employeeId')::integer FROM jsonb_array_elements(p_people) AS p(person)),
      p_month-7,(p_month+interval '1 month')::date+6) AS x
  ), shown AS (
    SELECT s.employee_id,d.day,s.status='effective' AS effective
    FROM selected AS s CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(s.version_id,s.employee_id)) AS d(day)
    WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7
      AND NOT (s.status='effective' AND EXISTS (SELECT 1 FROM elsewhere AS x
        WHERE x.employee_id=s.employee_id AND x.work_date=(d.day->>'date')::date AND x.in_force))
  ), planned AS (
    SELECT s.employee_id,s.day,s.effective FROM shown AS s
    UNION ALL
    SELECT x.employee_id,x.day,true FROM elsewhere AS x
    WHERE NOT EXISTS (SELECT 1 FROM shown AS s WHERE s.employee_id=x.employee_id AND (s.day->>'date')::date=x.work_date)
  ), sources AS (
    SELECT DISTINCT ON (t.employee_id,t.work_date) t.employee_id,t.work_date,jsonb_build_object(
      'caseId',t.case_id::text,'kind',t.kind,'people',t.people,
      'reviewers',coalesce((SELECT jsonb_agg(s.employee_id ORDER BY s.position) FROM hr.approval_case_step AS s
        WHERE s.case_id=t.case_id AND s.status IN ('approved','notified') AND s.employee_id IS NOT NULL),'[]'::jsonb)
    ) AS source
    FROM (
      SELECT a.case_id,a.closed_at,'swap'::text AS kind,to_jsonb(array_remove(ARRAY[w.employee_id,w.target_employee_id],NULL)) AS people,
        p.employee_id,d.work_date
      FROM hr.shift_swap AS w JOIN hr.approval_case AS a ON a.case_id=w.case_id
      CROSS JOIN LATERAL (VALUES (w.employee_id),(w.target_employee_id)) AS p(employee_id)
      CROSS JOIN LATERAL (VALUES (w.work_date),(w.target_date)) AS d(work_date)
      WHERE a.status='approved'
      UNION ALL
      SELECT a.case_id,a.closed_at,'substitute',jsonb_build_array(l.employee_id,x.employee_id),x.employee_id,x.work_date
      FROM hr.leave_substitute AS x JOIN hr.leave_request AS l ON l.case_id=x.case_id
      JOIN hr.approval_case AS a ON a.case_id=x.case_id
      WHERE a.status='approved'
    ) AS t
    JOIN jsonb_array_elements(p_people) AS q(person) ON t.employee_id=(q.person->>'employeeId')::integer
    WHERE t.work_date>=p_month-7 AND t.work_date<(p_month+interval '1 month')::date+7
    ORDER BY t.employee_id,t.work_date,t.closed_at DESC,t.case_id DESC
  )
  SELECT coalesce((SELECT v.revision FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft'),0),
    coalesce((SELECT jsonb_agg(d.day||jsonb_build_object('effective',d.effective)
        ||CASE WHEN d.effective AND src.source IS NOT NULL THEN jsonb_build_object('source',src.source)
          ELSE '{}'::jsonb END
        ORDER BY d.day->>'date',d.employee_id)
      FROM planned AS d
      LEFT JOIN sources AS src ON src.employee_id=d.employee_id AND src.work_date=(d.day->>'date')::date),'[]')
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_sheet_rules(p_unit integer, p_month date, p_employees integer[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH kept AS (
    SELECT s.setting FROM hr.roster_auto_setting AS s WHERE s.department_id = p_unit
  ), away AS (
    SELECT w.employee_id, w.work_date AS first, w.work_date AS last
    FROM hr.whole_leave_days(p_employees, (p_month - interval '1 month')::date, p_month - 1) AS w
    UNION ALL
    SELECT l."employeeId", l.first, l.last
    FROM jsonb_to_recordset(hr.long_leaves(p_employees, (p_month - interval '1 month')::date, p_month - 1, false))
      AS l("employeeId" integer, first date, last date)
  ), latest AS (
    -- Whichever unit's roster decides the day.
    SELECT DISTINCT ON (d.employee_id, d.work_date) d AS day
    FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = ANY(p_employees) AND v.status = 'effective' AND d.work_date BETWEEN (p_month - interval '1 month')::date AND p_month - 1
    ORDER BY d.employee_id, d.work_date, v.effective_at DESC, v.version_id DESC
  ), worked AS (
    SELECT (x.day).employee_id, (x.day).work_date, row_number() OVER (PARTITION BY (x.day).employee_id ORDER BY (x.day).work_date DESC) AS place
    FROM latest AS x
    WHERE (x.day).day_kind = 'work' AND EXISTS (SELECT 1 FROM hr.roster_day_segments(x.day))
      AND NOT EXISTS (SELECT 1 FROM away AS a WHERE a.employee_id = (x.day).employee_id AND (x.day).work_date BETWEEN a.first AND a.last)
  )
  SELECT jsonb_build_object(
    'setting', (SELECT k.setting FROM kept AS k),
    'employment', (SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'from', e.hire_date, 'to', e.resign_date)
        ORDER BY e.employee_id), '[]'::jsonb) FROM hr.employee AS e WHERE e.employee_id = ANY(p_employees)),
    -- The days off the month's last 自動排班 was asked to give each person.
    'daysOff', (SELECT r.days_off FROM hr.roster_auto_run AS r WHERE r.department_id = p_unit AND r.month_start = p_month
      ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1),
    -- How many days in a row each person has worked when the month begins.
    'worked', (SELECT coalesce(jsonb_object_agg(x.employee_id, x.days), '{}'::jsonb) FROM (
      SELECT w.employee_id, count(*) AS days FROM worked AS w WHERE p_month - w.work_date = w.place GROUP BY w.employee_id) AS x),
    -- For a unit that has saved nothing: when the shifts of the six months before began and ended, which its usual rules come from.
    'history', CASE WHEN NOT EXISTS (SELECT 1 FROM kept) THEN (
      SELECT coalesce(jsonb_agg(jsonb_build_array(d.employee_id, d.work_date, t.starts, t.ends) ORDER BY d.employee_id, d.work_date), '[]'::jsonb)
      FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
      JOIN hr.employee AS e ON e.employee_id = d.employee_id AND e.department_id = p_unit AND e.employment_status = 'active'
      CROSS JOIN LATERAL (
        SELECT extract(epoch FROM (min(s.starts_at) AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 AS starts,
          extract(epoch FROM (max(s.ends_at) AT TIME ZONE 'Asia/Taipei') - d.work_date)::integer / 60 AS ends
        FROM hr.roster_day_segments(d) AS s) AS t
      WHERE v.department_id = p_unit AND v.status = 'effective' AND v.month_start < p_month
        AND v.month_start >= (p_month - interval '6 months')::date AND d.day_kind = 'work' AND t.starts IS NOT NULL) END)
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_sheet_check(p_version bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH version AS (
    SELECT v.* FROM hr.roster_version AS v WHERE v.version_id = p_version
  ), overlap AS (
    SELECT o.* FROM hr.roster_version_overlaps(p_version, NULL) AS o
  ), away AS (
    SELECT d.employee_id, d.work_date FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE d.day_kind = 'work' AND EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = d.employee_id AND l.by_day AND a.status = 'approved' AND NOT isempty(hr.leave_taken(l, d.work_date)))
  ), force AS (
    SELECT e.version_id, e.month_start FROM version AS v JOIN hr.roster_version AS e
      ON e.department_id = v.department_id AND e.month_start = v.month_start AND e.status = 'effective' AND e.version_id <> v.version_id
  ), elsewhere AS (
    -- What another unit has in force for these people, and this version would take the place of.
    SELECT x.* FROM version AS v CROSS JOIN LATERAL hr.roster_days_elsewhere(v.department_id,
      ARRAY(SELECT DISTINCT d.employee_id FROM hr.roster_day AS d WHERE d.version_id = v.version_id),
      v.month_start, (v.month_start + interval '1 month')::date - 1) AS x WHERE x.in_force
  ), asked AS (
    SELECT DISTINCT l.employee_id, (s->>'date')::date AS work_date
    FROM version AS v JOIN hr.leave_request AS l ON NOT l.by_day
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
    WHERE (s->>'date')::date >= v.month_start AND (s->>'date')::date < v.month_start + interval '1 month'
  ), leave AS (
    -- People the version leaves out keep the roster in force.
    SELECT k.employee_id, k.work_date FROM asked AS k CROSS JOIN force AS f
    WHERE EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = p_version AND d.employee_id = k.employee_id)
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = f.version_id AND d.employee_id = k.employee_id
        AND d.work_date = k.work_date)
      AND NOT EXISTS (SELECT 1 FROM elsewhere AS x WHERE x.employee_id = k.employee_id AND x.work_date = k.work_date)
      AND (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(p_version, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
        IS DISTINCT FROM
        (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(f.version_id, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
    UNION
    -- A day left blank leaves the other unit's as it is.
    SELECT k.employee_id, k.work_date FROM asked AS k JOIN elsewhere AS x ON x.employee_id = k.employee_id AND x.work_date = k.work_date
    CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(p_version, k.employee_id)) AS own(day)
    WHERE (own.day->>'date')::date = k.work_date
      AND own.day - 'note' - 'shiftId' - 'duty' <> x.day - 'note' - 'shiftId' - 'duty' - 'unit'
  ), inside AS (
    -- A leave over several days can run across a day off, and would take a shift put there without its hours.
    SELECT DISTINCT d.employee_id, d.work_date
    FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
    JOIN hr.leave_request AS l ON l.employee_id = d.employee_id AND NOT l.by_day
      AND l.starts_at < s.ends_at AND l.ends_at > s.starts_at
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    WHERE d.day_kind = 'work' AND (EXISTS (SELECT 1 FROM force) OR EXISTS (SELECT 1 FROM elsewhere AS x WHERE x.employee_id = d.employee_id))
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(l.shifts) AS x WHERE (x->>'date')::date = d.work_date)
      AND NOT EXISTS (SELECT 1 FROM force AS f JOIN hr.roster_day AS k ON k.version_id = f.version_id WHERE k.employee_id = d.employee_id
        AND k.work_date = d.work_date AND k.day_kind = 'work')
  ), problems AS (
    SELECT o.employee_id, o.work_date, 'overlap' AS kind, CASE WHEN o.other_date = o.work_date THEN '當天的時段互相重疊'
      ELSE '和 ' || to_char(o.other_date, 'FMMM/FMDD') || ' 的班次時段重疊' END AS message FROM overlap AS o
    UNION ALL SELECT w.employee_id, w.work_date, 'longLeave', '已核准長假，不能排班' FROM away AS w
    UNION ALL SELECT l.employee_id, l.work_date, 'leave', '已有請假申請，請先銷假再改班' FROM leave AS l
    UNION ALL SELECT i.employee_id, i.work_date, 'leave', '在請假期間內，請先銷假再排班' FROM inside AS i
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'date', to_char(p.work_date, 'YYYY-MM-DD'),
    'kind', p.kind, 'message', p.message) ORDER BY p.work_date, p.employee_id, p.kind), '[]'::jsonb)
  FROM problems AS p
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_approval_version_issue(p_version bigint)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v hr.roster_version%ROWTYPE;
  conflict date;
BEGIN
  SELECT * INTO STRICT v FROM hr.roster_version WHERE version_id=p_version;
  IF NOT EXISTS(SELECT 1 FROM hr.roster_day WHERE version_id=p_version) THEN
    RETURN '請先排定至少一筆班次或休假。';
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d JOIN hr.employee AS e USING(employee_id)
    WHERE d.version_id=p_version AND (e.department_id IS DISTINCT FROM v.department_id
      OR e.employment_status <> 'active' OR d.work_date<v.month_start OR d.work_date>=v.month_start+interval '1 month')
  ) THEN RETURN '班表含有已不適用的人員或日期，請核對後重送。'; END IF;
  SELECT o.work_date INTO conflict FROM hr.roster_version_overlaps(p_version,NULL) AS o ORDER BY o.work_date LIMIT 1;
  IF FOUND THEN RETURN '班次在 ' || to_char(conflict,'YYYY-MM-DD') || ' 發生重疊，請核對後重送。'; END IF;
  RETURN NULL;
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

  SELECT o.work_date INTO conflict FROM hr.roster_version_overlaps(draft.version_id,p_employee) AS o ORDER BY o.work_date LIMIT 1;
  IF FOUND THEN
    RETURN hr.roster_approval_error(422,'班次在 ' || to_char(conflict,'YYYY-MM-DD') || ' 發生重疊，請核對後重送。');
  END IF;

  -- A former unit's day that 請假 was asked for on waits for 銷假 here as well.
  SELECT x.work_date INTO conflict
  FROM hr.roster_days_elsewhere(p_unit,ARRAY[p_employee],p_month,(p_month+interval '1 month')::date-1) AS x
  JOIN jsonb_array_elements(hr.roster_unit_sheet_check(draft.version_id)) AS c(problem)
    ON (c.problem->>'employeeId')::integer=x.employee_id AND (c.problem->>'date')::date=x.work_date AND c.problem->>'kind'='leave'
  WHERE x.in_force ORDER BY x.work_date LIMIT 1;
  IF FOUND THEN
    RETURN hr.roster_approval_error(422,to_char(conflict,'FMMM') || ' 月 ' || to_char(conflict,'FMDD')
      || ' 日已申請請假，請先銷假再改排。');
  END IF;

  days:=hr.roster_member_snapshot(draft.version_id,p_employee);
  IF days='[]'::jsonb THEN RETURN hr.roster_approval_error(422,'請先排定至少一筆班次或休假。'); END IF;

  BEGIN
    INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,snapshot)
    VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,days)
    RETURNING submission_id INTO submission;
    INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
    -- 特休假 and 補休假 are checked for the last time here, with this month counted; sending the unit and approving do not check them,
    -- so one person's balance cannot hold up the unit. Days of it that take the place of a former unit's are counted as back.
    IF EXISTS (
      SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
        AND d.day_kind='off' AND d.shift_code='AL'
    ) THEN
      available:=(hr.annual_leave_balance(p_employee)->>'availableMinutes')::integer
        +480*(SELECT count(*) FROM hr.roster_days_elsewhere(p_unit,ARRAY[p_employee],p_month,(p_month+interval '1 month')::date-1) AS x
        JOIN hr.roster_day AS d ON d.version_id=draft.version_id AND d.employee_id=x.employee_id AND d.work_date=x.work_date
        WHERE x.in_force AND x.day->>'code'='AL' AND d.shift_code IS DISTINCT FROM 'AL');
      IF available IS NULL OR available<0 THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
    END IF;
    IF EXISTS (
      SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
        AND d.day_kind='off' AND d.shift_code='CL'
    ) THEN
      available:=(hr.comp_leave_balance(p_employee)->>'availableMinutes')::integer
        +480*(SELECT count(*) FROM hr.roster_days_elsewhere(p_unit,ARRAY[p_employee],p_month,(p_month+interval '1 month')::date-1) AS x
        JOIN hr.roster_day AS d ON d.version_id=draft.version_id AND d.employee_id=x.employee_id AND d.work_date=x.work_date
        WHERE x.in_force AND x.day->>'code'='CL' AND d.shift_code IS DISTINCT FROM 'CL');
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

CREATE OR REPLACE FUNCTION hr.roster_unit_sheet_send(p_actor integer, p_unit integer, p_month date, p_changes jsonb, p_base_key text, p_hospital_action text, p_approve_on_submit boolean, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v bigint;
  before_case bigint;
  before_version bigint;
  force_version bigint;
  base jsonb;
  included integer[];
  planned jsonb;
  cell record;
  day hr.roster_day%ROWTYPE;
  shift bigint;
  preset bigint;
  duty bigint;
  written bigint;
  wanted int4range[];
  problems jsonb:='[]';
  person record;
  body jsonb;
  available integer;
  new_case bigint;
  owner integer;
  sender_role text;
  route record;
  stage jsonb;
  position integer:=1;
  choice text;
  blocked text;
  combined boolean;
  issue text;
  approval jsonb;
  failure text;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出目前由本人承接的單位班表。');
  END IF;
  SELECT jsonb_agg(jsonb_build_object('id',s.employee_id,'source',s.source,'version',s.version_id,'key',s.base_key))
    INTO base FROM hr.roster_unit_sheet_days(p_unit,p_month) AS s;
  IF base IS NULL OR base->0->>'key' IS DISTINCT FROM p_base_key THEN
    RETURN hr.roster_approval_error(409,'班表內容已更新，請重新載入並核對後再送出。') || '{"stale":true}';
  END IF;
  stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
  IF stage->>'routeReason' IS NOT NULL THEN RETURN hr.roster_approval_error(409,stage->>'routeReason'); END IF;
  IF p_approve_on_submit AND (NOT coalesce((stage->>'hospitalSender')::boolean,false) OR p_hospital_action IS NOT NULL) THEN
    RETURN hr.roster_approval_error(409,'目前的簽核人或送出條件已變更，請重新載入後確認。');
  END IF;
  IF p_approve_on_submit AND char_length(p_reason)>500 THEN
    RETURN hr.roster_approval_error(422,'簽核意見最多 500 字。');
  END IF;
  owner:=hr.roster_packet_owner(p_unit,0);
  SELECT m.role INTO sender_role FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=owner AND m.employee_id=p_actor
    ORDER BY (m.role='head') DESC,m.manager_id LIMIT 1;
  SELECT * INTO STRICT route FROM hr.approval_resolve_route(p_unit,p_actor,owner,'roster');
  IF (stage->>'needsHospitalAction')::boolean THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    choice:=p_hospital_action;
  ELSIF p_hospital_action IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,'院級處理方式由院級前一位簽核人決定。');
  ELSE
    choice:=CASE WHEN owner=1 THEN 'approve' ELSE 'decide' END;
  END IF;
  IF owner=1 THEN
    route.hospital_person:=p_actor;
    route.hospital_role:=sender_role;
  ELSIF choice='approve' AND route.hospital_person IS NULL THEN
    blocked:=route.hospital_reason;
  END IF;
  combined:=owner<>1 AND choice='approve' AND route.hospital_person IS NOT DISTINCT FROM p_actor;
  SELECT rv.version_id INTO before_version FROM hr.roster_version AS rv
    WHERE rv.department_id=p_unit AND rv.month_start=p_month AND rv.status='submitted' FOR UPDATE;
  SELECT a.case_id INTO before_case FROM hr.roster_approval_case AS a WHERE a.version_id=before_version;
  SELECT rv.version_id INTO force_version FROM hr.roster_version AS rv
    WHERE rv.department_id=p_unit AND rv.month_start=p_month AND rv.status='effective';
  -- The 特休假 and 補休假 each person had before.
  SELECT coalesce(jsonb_object_agg(d.employee_id||d.shift_code,d.days),'{}') INTO planned FROM (
    SELECT d.employee_id,d.shift_code,count(*) AS days FROM jsonb_array_elements(base) AS b
    JOIN hr.roster_day AS d ON d.version_id=(b->>'version')::bigint AND d.employee_id=(b->>'id')::integer
    WHERE d.day_kind='off' AND d.shift_code IN ('AL','CL') GROUP BY 1,2
  ) AS d;

  BEGIN
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=before_version;
    INSERT INTO hr.roster_version(department_id,month_start,version_no,status,updated_by_employee_id)
      SELECT p_unit,p_month,coalesce(max(version_no),0)+1,'submitted',p_actor
      FROM hr.roster_version WHERE department_id=p_unit AND month_start=p_month
      RETURNING version_id INTO v;
    FOR person IN SELECT (b->>'version')::bigint AS version_id,array_agg((b->>'id')::integer) AS people
      FROM jsonb_array_elements(base) AS b WHERE b->>'version' IS NOT NULL GROUP BY 1
    LOOP
      PERFORM hr.roster_copy_version_days(person.version_id,v,ARRAY(SELECT DISTINCT d.employee_id FROM hr.roster_day AS d
        WHERE d.version_id=person.version_id AND NOT d.employee_id=ANY(person.people)));
    END LOOP;

    FOR cell IN SELECT (c->>'employeeId')::integer AS employee_id,(c->>'date')::date AS work_date,c->>'kind' AS kind,
      c->>'code' AS code,nullif(btrim(c->>'note'),'') AS note,c->>'duty' AS duty,ARRAY(
        SELECT int4range(s.first::integer,e.last::integer) FROM jsonb_array_elements_text(c->'starts') WITH ORDINALITY AS s(first,n)
        JOIN jsonb_array_elements_text(c->'ends') WITH ORDINALITY AS e(last,n) USING(n) ORDER BY s.first::integer) AS times
      FROM jsonb_array_elements(coalesce(p_changes,'[]')) AS c
    LOOP
      SELECT d.* INTO day FROM hr.roster_day AS d
        WHERE d.version_id=v AND d.employee_id=cell.employee_id AND d.work_date=cell.work_date;
      shift:=NULL;
      preset:=NULL;
      duty:=NULL;
      IF cell.kind IS NOT NULL THEN
        shift:=hr.roster_resolve_shift(p_unit,cell.code,cell.kind);
        -- A code the unit no longer lists stays where it already was.
        IF shift IS NULL AND day.shift_code=cell.code AND day.day_kind=cell.kind THEN shift:=day.shift_type_id; END IF;
        IF shift IS NULL THEN
          problems:=problems||jsonb_build_object('employeeId',cell.employee_id,'date',cell.work_date,'kind','shift',
            'message','班別 '||cell.code||' 已不能使用，請改排其他班別');
          CONTINUE;
        END IF;
      END IF;
      IF cell.kind='work' THEN
        -- The unit's times now, or those the day already had, keep their preset; other times are the day's own.
        SELECT t.shift_type_version_id INTO preset FROM (
          SELECT active_version_id AS shift_type_version_id,0 AS priority FROM hr.roster_shift_type WHERE shift_type_id=shift
          UNION ALL SELECT day.shift_type_version_id,1 WHERE day.shift_type_id=shift
        ) AS t WHERE t.shift_type_version_id IS NOT NULL AND cell.times=ARRAY(
          SELECT int4range(s.start_minute,s.end_minute) FROM hr.roster_shift_type_segment AS s
          WHERE s.shift_type_version_id=t.shift_type_version_id ORDER BY s.start_minute
        ) ORDER BY t.priority LIMIT 1;
      END IF;
      IF cell.kind IS NOT NULL AND cell.duty IS NOT NULL THEN
        -- 值班 already on the day keeps the times it had there.
        SELECT x.shift_type_version_id INTO duty FROM hr.roster_shift_type_version AS x JOIN hr.roster_shift_type AS t USING(shift_type_id)
          WHERE x.shift_type_version_id=day.duty_version_id AND t.code=cell.duty;
        IF duty IS NULL THEN
          SELECT t.active_version_id INTO duty FROM hr.roster_shift_type AS t
            WHERE t.shift_type_id=hr.roster_resolve_shift(p_unit,cell.duty,'duty');
        END IF;
        IF duty IS NULL THEN
          problems:=problems||jsonb_build_object('employeeId',cell.employee_id,'date',cell.work_date,'kind','shift',
            'message','值班 '||cell.duty||' 已不能使用，請取消或改排');
          CONTINUE;
        END IF;
      END IF;
      DELETE FROM hr.roster_day WHERE roster_day_id=day.roster_day_id;
      IF cell.kind IS NOT NULL THEN
        INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id,duty_version_id)
          VALUES(v,cell.employee_id,cell.work_date,cell.kind,cell.code,shift,cell.note,preset,duty) RETURNING roster_day_id INTO written;
        IF cell.kind='work' AND preset IS NULL THEN
          INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
            SELECT written,part.n,(cell.work_date::timestamp+lower(part.times)*interval '1 minute') AT TIME ZONE 'Asia/Taipei',
              (cell.work_date::timestamp+upper(part.times)*interval '1 minute') AT TIME ZONE 'Asia/Taipei'
            FROM unnest(cell.times) WITH ORDINALITY AS part(times,n);
        END IF;
      END IF;
    END LOOP;

    SELECT coalesce(array_agg(DISTINCT d.employee_id),'{}') INTO included FROM hr.roster_day AS d WHERE d.version_id=v;
    IF included='{}' AND problems='[]' THEN
      RAISE EXCEPTION USING ERRCODE='P7150',MESSAGE=hr.roster_approval_error(422,'請先排定至少一筆班次或休假。')::text;
    END IF;
    -- Someone left out keeps the roster in force, so clearing a whole month would bring it back.
    SELECT problems||coalesce(jsonb_agg(jsonb_build_object('employeeId',x.employee_id,'date',NULL,'kind','empty',
      'message','班表已生效，不能整月清空，請改排休假')),'[]') INTO problems
    FROM (SELECT DISTINCT d.employee_id FROM jsonb_array_elements(base) AS b
      JOIN hr.roster_day AS d ON d.version_id=force_version AND d.employee_id=(b->>'id')::integer
      WHERE NOT d.employee_id=ANY(included)) AS x;

    -- Their own drafts give way.
    WITH dropped AS (
      DELETE FROM hr.roster_day AS d USING hr.roster_version AS rv
      WHERE rv.version_id=d.version_id AND rv.department_id=p_unit AND rv.month_start=p_month AND rv.status='draft'
        AND d.employee_id=ANY(included) RETURNING d.version_id
    )
    UPDATE hr.roster_version SET revision=revision+1,updated_by_employee_id=p_actor
      WHERE version_id IN (SELECT version_id FROM dropped);
    WITH old AS (
      UPDATE hr.roster_member_submission AS m SET status='replaced'
      WHERE m.department_id=p_unit AND m.month_start=p_month AND m.status='submitted'
        AND m.employee_id IN (SELECT (b->>'id')::integer FROM jsonb_array_elements(base) AS b)
      RETURNING m.submission_id
    )
    INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) SELECT submission_id,p_actor,'replace' FROM old;
    IF before_case IS NOT NULL THEN
      INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(before_case,p_actor,'replace');
    END IF;
    IF problems<>'[]' THEN RAISE EXCEPTION USING ERRCODE='P7151',MESSAGE=problems::text; END IF;
    problems:=hr.roster_unit_sheet_check(v);
    IF problems<>'[]' THEN RAISE EXCEPTION USING ERRCODE='P7151',MESSAGE=problems::text; END IF;
    IF coalesce(before_version,force_version) IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(base) AS b
      WHERE hr.roster_member_snapshot(v,(b->>'id')::integer)
        IS DISTINCT FROM hr.roster_member_snapshot(coalesce(before_version,force_version),(b->>'id')::integer)
    ) THEN
      RAISE EXCEPTION USING ERRCODE='P7150',MESSAGE=hr.roster_approval_error(409,CASE WHEN before_version IS NULL
        THEN '內容和已生效的班表相同，不需要送出。' ELSE '內容和簽核中的班表相同，不需要重新送出。' END)::text;
    END IF;

    INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,block_reason,workflow_mode)
      VALUES(v,p_actor,p_actor,sender_role,blocked,'unit') RETURNING case_id INTO new_case;
    WITH sent AS (
      INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,snapshot)
        SELECT p_unit,p_month,x.id,v,p_actor,hr.roster_member_snapshot(v,x.id) FROM unnest(included) AS x(id) ORDER BY x.id
        RETURNING submission_id
    ), noted AS (
      INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) SELECT submission_id,p_actor,'submit' FROM sent
    )
    INSERT INTO hr.roster_approval_case_member(case_id,submission_id) SELECT new_case,submission_id FROM sent;

    -- 特休 and 補休: only days added to what the person had are checked, with those given up counted as back.
    FOR person IN
      SELECT d.employee_id,d.shift_code AS code FROM hr.roster_day AS d
      WHERE d.version_id=v AND d.day_kind='off' AND d.shift_code IN ('AL','CL')
      GROUP BY 1,2 HAVING count(*)>coalesce((planned->>(d.employee_id||d.shift_code))::integer,0) ORDER BY 1,2
    LOOP
      body:=CASE person.code WHEN 'AL' THEN hr.annual_leave_balance(person.employee_id)
        ELSE hr.comp_leave_balance(person.employee_id) END;
      available:=(body->>'availableMinutes')::integer+480*(SELECT count(*) FROM hr.roster_day AS d
        WHERE d.version_id=force_version AND d.employee_id=person.employee_id AND d.day_kind='off' AND d.shift_code=person.code
          AND NOT EXISTS (SELECT 1 FROM hr.roster_day AS n WHERE n.version_id=v AND n.employee_id=d.employee_id
            AND n.work_date=d.work_date AND n.day_kind='off' AND n.shift_code=person.code))
        +480*(SELECT count(*) FROM hr.roster_days_elsewhere(p_unit,ARRAY[person.employee_id],p_month,(p_month+interval '1 month')::date-1) AS x
          JOIN hr.roster_day AS n ON n.version_id=v AND n.employee_id=x.employee_id AND n.work_date=x.work_date
          WHERE x.in_force AND x.day->>'code'=person.code AND n.shift_code IS DISTINCT FROM person.code);
      IF available IS NULL OR available<0 THEN
        problems:=problems||jsonb_build_object('employeeId',person.employee_id,'date',NULL,'kind','balance','message',
          CASE WHEN available IS NULL THEN '尚未設定特休起始餘額，請洽人事'
            ELSE CASE person.code WHEN 'AL' THEN '特休' ELSE '補休' END||'餘額不足 '
              ||concat_ws(' ',nullif(-available/60,0)||' 小時',nullif(-available%60,0)||' 分') END);
      END IF;
    END LOOP;
    IF problems<>'[]' THEN RAISE EXCEPTION USING ERRCODE='P7151',MESSAGE=problems::text; END IF;

    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(new_case,p_actor,'submit');
    IF owner<>1 AND NOT combined THEN
      INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
        SELECT new_case,1,p_actor,array_agg(p.department_id ORDER BY p.depth),'approve','approved'
        FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
        WHERE p.department_id<>1 AND m.employee_id=p_actor;
      INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,1,p_actor,'approve');
      position:=2;
    END IF;
    IF owner<>1 THEN
      INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
        SELECT new_case,position+s.ordinality-1,(s.step->>'employee_id')::integer,
          ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x),'approve','waiting'
        FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step,ordinality);
      position:=position+jsonb_array_length(route.lower_steps);
    END IF;
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,hospital_role,action,status)
      VALUES(new_case,position,route.hospital_person,
        CASE WHEN combined THEN ARRAY[1,owner] ELSE ARRAY[1] END,route.hospital_role,choice,
        CASE WHEN combined THEN 'approved' ELSE 'waiting' END);
    IF combined THEN
      INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,position,p_actor,'approve');
    END IF;
    issue:=hr.roster_packet_issue(new_case);
    IF issue IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='P7150',MESSAGE=hr.roster_approval_error(422,issue)::text; END IF;
    IF p_changes IS NOT NULL THEN
      DELETE FROM hr.roster_unit_plan WHERE department_id=p_unit AND month_start=p_month;
    END IF;
    IF p_approve_on_submit THEN
      approval:=hr.roster_unit_review(p_actor,new_case,'approve',position,p_reason,NULL);
      IF NOT coalesce((approval->>'effective')::boolean,false) THEN
        RAISE EXCEPTION USING ERRCODE='P7150',MESSAGE=CASE WHEN approval?'error' THEN approval
          ELSE hr.roster_approval_error(409,'此批班表尚無法完成簽核。') END::text;
      END IF;
      RETURN approval;
    END IF;
    IF choice='notify' OR combined THEN PERFORM hr.roster_packet_finish(p_actor,new_case); END IF;
    RETURN jsonb_build_object('caseId',new_case::text,'effective',choice='notify' OR combined);
  EXCEPTION WHEN SQLSTATE 'P7150' THEN
    RETURN SQLERRM::jsonb;
  WHEN SQLSTATE 'P7151' THEN
    failure:=SQLERRM;
    SELECT jsonb_agg(p||jsonb_build_object('name',e.name) ORDER BY p->>'date',e.employee_no) INTO problems
      FROM jsonb_array_elements(failure::jsonb) AS p JOIN hr.employee AS e ON e.employee_id=(p->>'employeeId')::integer;
    -- 主管簽核 shows the message alone.
    RETURN hr.roster_approval_error(422,CASE WHEN p_changes IS NULL THEN (
        SELECT string_agg((p->>'name')||coalesce(' '||to_char((p->>'date')::date,'FMMM/FMDD'),'')||'：'||(p->>'message')||'。','')
        FROM (SELECT p FROM jsonb_array_elements(problems) AS p LIMIT 5) AS first)
      ELSE '有 '||jsonb_array_length(problems)||' 處需要調整才能送出。' END)||jsonb_build_object('problems',problems);
  END;
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_copy_version_days(p_source bigint, p_target bigint, p_omit integer[])
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'pg_catalog'
AS $function$
  WITH copied AS (
    INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id,duty_version_id)
    SELECT p_target,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id,duty_version_id FROM hr.roster_day
    WHERE version_id=p_source AND NOT employee_id=ANY(p_omit)
      -- A day in force that another unit has planned anew since stays as that unit has it.
      AND NOT EXISTS (
        SELECT 1 FROM hr.roster_version AS source JOIN hr.roster_day AS later ON later.employee_id=roster_day.employee_id
          AND later.work_date=roster_day.work_date
        JOIN hr.roster_version AS lv ON lv.version_id=later.version_id AND lv.status='effective' AND lv.department_id<>source.department_id
        WHERE source.version_id=p_source AND (lv.effective_at,lv.version_id)>(source.effective_at,source.version_id))
    ON CONFLICT (version_id,employee_id,work_date) DO NOTHING
    RETURNING roster_day_id,employee_id,work_date
  )
  INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
  SELECT c.roster_day_id,s.segment_no,s.starts_at,s.ends_at FROM copied AS c
  JOIN hr.roster_day AS d USING(employee_id,work_date)
  JOIN hr.roster_shift_segment AS s ON s.roster_day_id=d.roster_day_id
  WHERE d.version_id=p_source AND d.shift_type_version_id IS NULL
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_case_apply(p_case bigint, p_actor integer, p_changes jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  person integer;
  part record;
  replaced bigint;
  written bigint;
  gone text;
  item jsonb;
  target bigint;
BEGIN
  FOR person IN
    SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(p_changes) AS c ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7101, person);
  END LOOP;
  PERFORM pg_advisory_xact_lock(8292, 1);

  -- Whoever takes a shift must still be working here; giving a day back needs nobody.
  SELECT string_agg(DISTINCT e.name, '、') INTO gone
  FROM jsonb_array_elements(p_changes) AS c JOIN hr.employee AS e ON e.employee_id = (c->>'employeeId')::integer
  WHERE c->'after'->>'kind' = 'work' AND e.employment_status <> 'active';
  IF gone IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = gone || ' 已離職或留職停薪，請退回申請人。';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) AS c
    JOIN hr.roster_day AS d ON d.employee_id = (c->>'employeeId')::integer
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    -- A draft left in a former unit concerns nobody who left it.
    JOIN hr.employee AS e ON e.employee_id = d.employee_id
    WHERE (v.status = 'submitted' OR v.status = 'draft' AND v.department_id = e.department_id) AND v.month_start = date_trunc('month', (c->>'date')::date)::date
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '班表修改中，請待班表簽核完成後再處理。';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) AS c
    WHERE hr.roster_day_content(hr.roster_effective_day((c->>'employeeId')::integer, (c->>'date')::date))
      IS DISTINCT FROM hr.roster_day_content(c->'before')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '班表已異動，請退回申請人。';
  END IF;
  IF hr.roster_case_overlap(p_changes) THEN
    RAISE EXCEPTION USING ERRCODE = 'P7104', MESSAGE = '調班後會有時段重疊，請退回申請人。';
  END IF;

  FOR part IN
    SELECT v.department_id, v.month_start, v.version_id, jsonb_agg(c ORDER BY c->>'date', c->>'employeeId') AS changes
    FROM jsonb_array_elements(p_changes) AS c
    JOIN hr.roster_version AS v
      ON v.version_id = (hr.roster_effective_day((c->>'employeeId')::integer, (c->>'date')::date)->>'versionId')::bigint
    GROUP BY v.department_id, v.month_start, v.version_id
    ORDER BY v.month_start, v.department_id
  LOOP
    SELECT v.version_id INTO replaced FROM hr.roster_version AS v WHERE v.version_id = part.version_id FOR UPDATE;
    UPDATE hr.roster_version SET status = 'superseded' WHERE version_id = replaced;
    INSERT INTO hr.roster_version(department_id, month_start, version_no, status, updated_by_employee_id, effective_at,
      source_case_id)
    SELECT part.department_id, part.month_start, max(v.version_no) + 1, 'effective', p_actor, statement_timestamp(), p_case
    FROM hr.roster_version AS v WHERE v.department_id = part.department_id AND v.month_start = part.month_start
    RETURNING version_id INTO written;
    PERFORM hr.roster_copy_version_days(replaced, written, '{}');
    FOR item IN SELECT * FROM jsonb_array_elements(part.changes) LOOP
      IF item->'after'->>'unscheduled' = 'true' THEN
        DELETE FROM hr.roster_day
        WHERE version_id = written AND employee_id = (item->>'employeeId')::integer AND work_date = (item->>'date')::date;
        CONTINUE;
      END IF;
      IF item->'before'->>'unscheduled' = 'true' THEN
        INSERT INTO hr.roster_day(version_id, employee_id, work_date, day_kind, shift_code, shift_type_id,
          shift_type_version_id, duty_version_id)
        VALUES (written, (item->>'employeeId')::integer, (item->>'date')::date, item->'after'->>'kind',
          item->'after'->>'code', (item->'after'->>'shiftTypeId')::bigint,
          (item->'after'->>'shiftTypeVersionId')::bigint, (item->'after'->'duty'->>'versionId')::bigint)
        RETURNING roster_day_id INTO target;
      ELSE
        UPDATE hr.roster_day SET day_kind = item->'after'->>'kind', shift_code = item->'after'->>'code',
          shift_type_id = (item->'after'->>'shiftTypeId')::bigint,
          shift_type_version_id = (item->'after'->>'shiftTypeVersionId')::bigint,
          duty_version_id = (item->'after'->'duty'->>'versionId')::bigint
        WHERE version_id = written AND employee_id = (item->>'employeeId')::integer AND work_date = (item->>'date')::date
        RETURNING roster_day_id INTO target;
        DELETE FROM hr.roster_shift_segment WHERE roster_day_id = target;
      END IF;
      IF item->'after'->>'shiftTypeVersionId' IS NULL THEN
        INSERT INTO hr.roster_shift_segment(roster_day_id, segment_no, starts_at, ends_at)
        SELECT target, s.ordinality, (s.part->>'start')::timestamptz, (s.part->>'end')::timestamptz
        FROM jsonb_array_elements(item->'after'->'segments') WITH ORDINALITY AS s(part, ordinality);
      END IF;
    END LOOP;
  END LOOP;
END;
$function$
;

RESET ROLE;
