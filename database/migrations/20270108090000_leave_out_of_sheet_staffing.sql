SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- The daily staffing of 全單位排班, 主管簽核 and 自動排班 leaves out whoever is on approved leave for a whole shift.
-- * whole_leave_days is new: the shifts approved leave takes whole, as roster_unit_view worked them out itself until now.
-- * roster_unit_sheet and roster_review_month name them for the month and the day before it, without the kind of leave.
-- * roster_unit_view reads the new function and answers as before.
-- * No row is written.

CREATE FUNCTION hr.whole_leave_days(p_employees integer[], p_from date, p_to date)
 RETURNS TABLE(employee_id integer, work_date date)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- The effective shifts approved leave takes whole, by one leave or several together. 長假 is hr.long_leaves.
  SELECT x.employee_id, x.work_date
  FROM (
    SELECT e.id AS employee_id, s.work_date, y.taken
    FROM (SELECT DISTINCT i AS id FROM unnest(p_employees) AS i) AS e
    CROSS JOIN LATERAL (SELECT range_agg(tstzrange(l.starts_at, l.ends_at)) AS taken, jsonb_agg(l.shifts) AS shifts
      FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
      WHERE l.employee_id=e.id AND NOT l.by_day AND a.status='approved'
        AND l.starts_at < (p_to+2)::timestamp AT TIME ZONE 'Asia/Taipei'
        AND l.ends_at > (p_from-1)::timestamp AT TIME ZONE 'Asia/Taipei') AS y
    CROSS JOIN LATERAL (SELECT DISTINCT (d->>'date')::date AS work_date
      FROM jsonb_array_elements(y.shifts) AS c CROSS JOIN LATERAL jsonb_array_elements(c) AS d) AS s
  ) AS x
  CROSS JOIN LATERAL (SELECT hr.roster_effective_day(x.employee_id, x.work_date) AS day) AS r
  CROSS JOIN LATERAL (SELECT range_agg(tstzrange((p->>'start')::timestamptz, (p->>'end')::timestamptz)) AS worked
    FROM jsonb_array_elements(r.day->'segments') AS p) AS w
  WHERE x.work_date BETWEEN p_from AND p_to AND r.day->>'kind'='work' AND w.worked <@ x.taken
  ORDER BY x.work_date, x.employee_id
$function$;
REVOKE ALL ON FUNCTION hr.whole_leave_days(integer[], date, date) FROM PUBLIC;

CREATE OR REPLACE FUNCTION hr.roster_unit_view(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH viewer AS (
    SELECT 1 WHERE hr.roster_approval_scope(p_actor, p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), member AS (
    SELECT 1 FROM hr.employee AS e JOIN hr.department AS d USING (department_id)
    WHERE e.employee_id=p_actor AND e.department_id=p_unit AND e.employment_status='active' AND d.is_active
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), people AS (
    SELECT e.employee_id, e.employee_no, e.name, t.name AS job_title
    FROM member CROSS JOIN hr.employee AS e LEFT JOIN hr.job_title AS t USING (job_title_id)
    WHERE e.department_id=p_unit AND e.employment_status='active'
  ), absent AS (
    -- The effective shifts approved leave takes whole, in the month and the week either side of it.
    SELECT x.employee_id, x.work_date
    FROM viewer CROSS JOIN LATERAL hr.whole_leave_days(
      ARRAY(SELECT e.employee_id FROM hr.employee AS e WHERE e.department_id=p_unit AND e.employment_status='active'),
      p_month-7, (p_month+interval '1 month')::date+6) AS x
  )
  -- Colleagues see that someone is off, not that it is leave; whoever manages the unit, reading its roster elsewhere, gets
  -- these days alone.
  SELECT jsonb_build_object('leaveDays', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', b.employee_id,
      'date', b.work_date) ORDER BY b.work_date, b.employee_id) FROM absent AS b), '[]'::jsonb))
    || coalesce((SELECT jsonb_build_object(
    'people', coalesce((SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'name', p.name,
      'jobTitle', p.job_title) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o
        WHERE o.department_id=p_unit), p.employee_id), p.employee_no) FROM people AS p), '[]'::jsonb),
    -- A colleague's day off reads 休假 whatever it is, so no one can tell who planned 特休假.
    'days', coalesce((SELECT jsonb_agg(CASE WHEN day->>'kind'='off' AND (day->>'employeeId')::integer<>p_actor
        THEN day - 'note' - 'shiftId' || '{"code":"OFF","name":"休假"}'::jsonb ELSE day - 'note' END ORDER BY day->>'date', (day->>'employeeId')::integer)
      FROM hr.roster_workspace_draft(p_unit, p_month,
        (SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id)) FROM people AS p)) AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.days) AS day), '[]'::jsonb),
    -- Colleagues see that someone is on 長假, not the 假別.
    'longLeaves', hr.long_leaves(ARRAY(SELECT p.employee_id FROM people AS p), p_month-7,
      (p_month+interval '1 month')::date+6, false))
  FROM member), '{}'::jsonb)
  FROM viewer
$function$;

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

  WITH base AS (
    SELECT s.*, CASE WHEN s.version_id IS NULL THEN '[]'::jsonb ELSE hr.roster_member_snapshot(s.version_id, s.employee_id) END AS days
    FROM hr.roster_unit_sheet_days(p_unit, p_month) AS s
  ), force AS (
    SELECT v.version_id FROM hr.roster_version AS v
    WHERE v.department_id = p_unit AND v.month_start = p_month AND v.status = 'effective'
  ), counted AS (
    -- The days of 特休假 and 補休假 the balances have taken off for this month already, given back so that the sheet can take
    -- off what it shows: the roster in force, the one it starts from, and a draft nobody sent.
    SELECT b.employee_id, d.shift_code AS code, count(DISTINCT d.work_date) AS days
    FROM base AS b JOIN hr.roster_day AS d ON d.employee_id = b.employee_id AND d.day_kind = 'off' AND d.shift_code IN ('AL', 'CL')
    JOIN hr.roster_version AS v ON v.version_id = d.version_id AND v.department_id = p_unit AND v.month_start = p_month
    WHERE (v.status = 'effective' OR v.version_id = b.version_id OR (v.status = 'draft' AND b.source = 'none'
        AND p_month >= date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date))
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = d.employee_id AND l.by_day AND a.status = 'approved' AND NOT isempty(hr.leave_taken(l, d.work_date)))
    GROUP BY b.employee_id, d.shift_code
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
      JOIN hr.roster_day AS d ON d.version_id = f.version_id AND d.employee_id = b.employee_id AND d.work_date = (s->>'date')::date),
      '[]'::jsonb)
  INTO v_people, v_days, v_previous, v_asked;

  -- The last day of the month before: a night shift then still staffs the first.
  SELECT coalesce(jsonb_agg(day ORDER BY p.id), '[]'::jsonb) INTO v_before
  FROM hr.roster_version AS v CROSS JOIN unnest(v_ids) AS p(id)
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id, p.id)) AS day
  WHERE v.department_id = p_unit AND v.month_start = (p_month - interval '1 month')::date AND v.status = 'effective'
    AND (day->>'date')::date = p_month - 1;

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
    'month', v_month, 'baseKey', v_key, 'people', v_people, 'days', v_days, 'previous', v_previous, 'before', v_before, 'leaveDays', v_asked,
    -- Whom approved leave takes off a whole shift, from the last day of the month before.
    'wholeLeaveDays', (SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', w.employee_id, 'date', w.work_date)
      ORDER BY w.work_date, w.employee_id), '[]'::jsonb)
      FROM hr.whole_leave_days(v_ids, p_month - 1, (p_month + interval '1 month')::date - 1) AS w),
    'longLeaves', hr.long_leaves(v_ids, p_month, (p_month + interval '1 month')::date - 1, true),
    'shifts', hr.roster_shift_options(p_unit),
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
$function$;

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
  ), counted AS (
    -- The days of 特休假 and 補休假 the balances have taken off for this month already, as hr.roster_planned_leave counts them,
    -- given back so that the page can take off the days it shows, also those of a case the roster in force differs from.
    SELECT r.employee_id,d.shift_code AS code,count(DISTINCT d.work_date) AS days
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
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id=l.case_id
        WHERE l.employee_id=d.employee_id AND l.by_day AND a.status='approved' AND NOT isempty(hr.leave_taken(l,d.work_date)))
    GROUP BY r.employee_id,d.shift_code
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
    WHERE old.days<>'[]' AND coalesce(r.snapshot,'[]')<>'[]'),'[]') INTO members,days,changes;

  -- The last day of the month before: a night shift then still staffs the first.
  SELECT coalesce(jsonb_agg(day ORDER BY (m->>'employeeId')::integer),'[]') INTO month_before
  FROM hr.roster_version AS v CROSS JOIN jsonb_array_elements(members) AS m
  CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(v.version_id,(m->>'employeeId')::integer)) AS day
  WHERE v.department_id=p_unit AND v.month_start=(p_month-interval '1 month')::date AND v.status='effective'
    AND (day->>'date')::date=p_month-1;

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
    'people',members,'days',days,'changes',changes,'before',month_before,'leaveDays',duty_leave,
    -- Whom approved leave takes off a whole shift, from the last day of the month before.
    'wholeLeaveDays',(SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId',w.employee_id,'date',w.work_date)
      ORDER BY w.work_date,w.employee_id),'[]')
      FROM hr.whole_leave_days(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
        p_month-1,(p_month+interval '1 month')::date-1) AS w),
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$;

RESET ROLE;
