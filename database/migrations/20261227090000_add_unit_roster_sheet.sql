SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 全單位排班: whoever sends a unit's roster arranges the whole of it on one sheet and sends it again whenever it changes.
-- * Table hr.roster_unit_plan holds the changes not sent yet, seen by nobody else and counted nowhere; hr.roster_unit_order the
--   order the unit's people are listed in.
-- * Sending writes a whole version of the unit's roster and a new submission for each person in it. The case before it, when
--   still being approved, is withdrawn with a 'replace' event; submissions it takes over become 'replaced'. What is in force
--   stays in force until the new one is approved.
-- * A case returned or taken back stays with the sender: people's submissions stand until one of them is returned.
-- * New day off RQ 預約休. No other row is written.
-- * Six new functions; the changed ones keep their signatures and grants.

CREATE TABLE hr.roster_unit_plan (
  department_id integer NOT NULL REFERENCES hr.department(department_id) ON DELETE RESTRICT,
  month_start date NOT NULL CHECK (extract(day FROM month_start) = 1),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  -- [{employeeId, date, kind, code, note, starts, ends}]; kind null empties the day, minutes count from its midnight.
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  -- {employeeId: content key} of the rosters the changes were made on, to tell whose changed since.
  base_key jsonb NOT NULL CHECK (jsonb_typeof(base_key) = 'object'),
  updated_by_employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (department_id, month_start)
);
ALTER TABLE hr.roster_unit_plan ENABLE ROW LEVEL SECURITY;

CREATE TABLE hr.roster_unit_order (
  department_id integer PRIMARY KEY REFERENCES hr.department(department_id) ON DELETE RESTRICT,
  employee_ids integer[] NOT NULL CHECK (array_position(employee_ids, NULL) IS NULL),
  updated_by_employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE hr.roster_unit_order ENABLE ROW LEVEL SECURITY;

ALTER TABLE hr.roster_member_submission DROP CONSTRAINT roster_member_submission_status_check,
  ADD CONSTRAINT roster_member_submission_status_check CHECK (status IN ('submitted', 'withdrawn', 'returned', 'replaced'));
ALTER TABLE hr.roster_member_submission_event DROP CONSTRAINT roster_member_submission_event_action_check,
  ADD CONSTRAINT roster_member_submission_event_action_check CHECK (action IN ('submit', 'withdraw', 'return', 'replace'));
ALTER TABLE hr.roster_approval_event DROP CONSTRAINT roster_approval_event_action_check,
  ADD CONSTRAINT roster_approval_event_action_check CHECK (action IN ('submit', 'withdraw', 'approve', 'return', 'reject',
    'effective', 'notify', 'reopen', 'replace'));
ALTER TABLE hr.admin_identity_switch_action DROP CONSTRAINT admin_identity_switch_action_action_check,
  ADD CONSTRAINT admin_identity_switch_action_action_check CHECK (action IN ('saveDraft', 'deleteDraft', 'memberSubmit',
    'memberWithdraw', 'aggregate', 'withdraw', 'approve', 'return', 'reject', 'returnMember', 'unitSave', 'unitSend', 'unitOrder'));

INSERT INTO hr.roster_shift_type(code, name, kind, sort_order) VALUES ('RQ', '預約休', 'off', 82);

-- Where each person's roster on the unit's sheet comes from, the newest first: `member` what they sent and is not in a unit's
-- case yet, `case` the unit's case being approved, returned or taken back, `effective` the roster in force, `none` otherwise.
-- content_key tells whether a person's days changed, base_key whether anything on the sheet did.
CREATE FUNCTION hr.roster_unit_sheet_days(p_unit integer, p_month date)
 RETURNS TABLE(employee_id integer, source text, version_id bigint, submission_id bigint, content_key text, base_key text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH people AS (
    SELECT e.employee_id FROM hr.employee AS e JOIN hr.department AS d ON d.department_id = e.department_id
    WHERE e.department_id = p_unit AND e.employment_status = 'active' AND d.is_active
  ), latest_case AS (
    SELECT * FROM (
      SELECT a.case_id, v.version_id, v.status FROM hr.roster_approval_case AS a
      JOIN hr.roster_version AS v ON v.version_id = a.version_id
      WHERE v.department_id = p_unit AND v.month_start = p_month AND a.workflow_mode = 'unit'
      ORDER BY v.version_no DESC LIMIT 1
    ) AS newest WHERE newest.status IN ('submitted', 'returned', 'withdrawn')
  ), sent AS (
    SELECT b.employee_id, 'member' AS source, v.version_id, b.submission_id, 0 AS priority
    FROM hr.roster_unit_batch(p_unit, p_month) AS b
    JOIN hr.roster_version AS v ON v.department_id = p_unit AND v.month_start = p_month AND v.status = 'draft'
    UNION ALL
    SELECT m.employee_id, 'case', c.version_id, m.submission_id, 1
    FROM latest_case AS c JOIN hr.roster_approval_case_member AS link ON link.case_id = c.case_id
    JOIN hr.roster_member_submission AS m ON m.submission_id = link.submission_id AND m.status = 'submitted'
    UNION ALL
    SELECT DISTINCT d.employee_id, 'effective', v.version_id, NULL::bigint, 2
    FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE v.department_id = p_unit AND v.month_start = p_month AND v.status = 'effective'
  ), chosen AS (
    SELECT DISTINCT ON (p.employee_id) p.employee_id, coalesce(s.source, 'none') AS source, s.version_id, s.submission_id
    FROM people AS p LEFT JOIN sent AS s ON s.employee_id = p.employee_id
    ORDER BY p.employee_id, s.priority
  ), keyed AS (
    SELECT c.*, md5(CASE WHEN c.version_id IS NULL THEN '[]'
      ELSE hr.roster_member_snapshot(c.version_id, c.employee_id)::text END) AS content_key
    FROM chosen AS c
  )
  SELECT k.employee_id, k.source, k.version_id, k.submission_id, k.content_key,
    md5(string_agg(concat_ws(':', k.employee_id, k.source, k.version_id, k.content_key), ',') OVER (
      ORDER BY k.employee_id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))
  FROM keyed AS k
$function$
;

-- What keeps a version of a unit's roster from being sent, by person and day: shifts that overlap, shifts within an approved
-- 長假, and days changed though 請假 was asked for on the shift in force, whose hours were counted by it.
CREATE FUNCTION hr.roster_unit_sheet_check(p_version bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH version AS (
    SELECT v.* FROM hr.roster_version AS v WHERE v.version_id = p_version
  ), overlap AS (
    SELECT DISTINCT d.employee_id, d.work_date, other.work_date AS other_date
    FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
    JOIN hr.roster_day AS other ON other.employee_id = d.employee_id AND other.work_date BETWEEN d.work_date - 1 AND d.work_date + 1
    JOIN hr.roster_version AS ov ON ov.version_id = other.version_id
    CROSS JOIN LATERAL hr.roster_day_segments(other) AS os
    WHERE ov.status IN ('draft', 'submitted', 'effective')
      AND (other.version_id <> d.version_id OR (s.roster_day_id, s.segment_no) <> (os.roster_day_id, os.segment_no))
      AND NOT (ov.version_id <> v.version_id AND ov.status = 'effective' AND ov.department_id = v.department_id
        AND ov.month_start = v.month_start)
      AND hr.roster_paid_ranges(d.shift_code, d.work_date, s.starts_at, s.ends_at)
        && hr.roster_paid_ranges(other.shift_code, other.work_date, os.starts_at, os.ends_at)
  ), away AS (
    SELECT d.employee_id, d.work_date FROM version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
    WHERE d.day_kind = 'work' AND EXISTS (
      SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
      WHERE l.employee_id = d.employee_id AND l.by_day AND a.status = 'approved' AND NOT isempty(hr.leave_taken(l, d.work_date)))
  ), force AS (
    SELECT e.version_id, e.month_start FROM version AS v JOIN hr.roster_version AS e
      ON e.department_id = v.department_id AND e.month_start = v.month_start AND e.status = 'effective' AND e.version_id <> v.version_id
  ), asked AS (
    SELECT DISTINCT l.employee_id, (s->>'date')::date AS work_date
    FROM force AS f JOIN hr.leave_request AS l ON NOT l.by_day
    JOIN hr.approval_case AS a ON a.case_id = l.case_id AND a.status IN ('submitted', 'approved')
    CROSS JOIN LATERAL jsonb_array_elements(l.shifts) AS s
    WHERE (s->>'date')::date >= f.month_start AND (s->>'date')::date < f.month_start + interval '1 month'
  ), leave AS (
    -- People the version leaves out keep the roster in force.
    SELECT k.employee_id, k.work_date FROM asked AS k CROSS JOIN force AS f
    WHERE EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = p_version AND d.employee_id = k.employee_id)
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = f.version_id AND d.employee_id = k.employee_id
        AND d.work_date = k.work_date)
      AND (SELECT day - 'note' - 'shiftId' FROM jsonb_array_elements(hr.roster_member_snapshot(p_version, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
        IS DISTINCT FROM
        (SELECT day - 'note' - 'shiftId' FROM jsonb_array_elements(hr.roster_member_snapshot(f.version_id, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
  ), problems AS (
    SELECT o.employee_id, o.work_date, 'overlap' AS kind, CASE WHEN o.other_date = o.work_date THEN '當天的時段互相重疊'
      ELSE '和 ' || to_char(o.other_date, 'FMMM/FMDD') || ' 的班次時段重疊' END AS message FROM overlap AS o
    UNION ALL SELECT w.employee_id, w.work_date, 'longLeave', '已核准長假，不能排班' FROM away AS w
    UNION ALL SELECT l.employee_id, l.work_date, 'leave', '已有請假申請，請先銷假再改班' FROM leave AS l
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', p.employee_id, 'date', to_char(p.work_date, 'YYYY-MM-DD'),
    'kind', p.kind, 'message', p.message) ORDER BY p.work_date, p.employee_id, p.kind), '[]'::jsonb)
  FROM problems AS p
$function$
;

-- The unit's sheet for one month: everyone's roster to start from, the changes kept but not sent, and what sending would do.
CREATE FUNCTION hr.roster_unit_sheet(p_actor integer, p_unit integer, p_month date)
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
    coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('employeeId', b.employee_id, 'date', s->>'date'))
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
$function$
;

-- Keeps the sender's unsent changes. Nothing else reads them, so shifts may still overlap here.
CREATE FUNCTION hr.roster_unit_sheet_save(p_actor integer, p_unit integer, p_month date, p_revision integer, p_changes jsonb,
  p_keys jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_revision integer;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排定目前由本人承接的單位班表。');
  END IF;
  SELECT p.revision INTO v_revision FROM hr.roster_unit_plan AS p
  WHERE p.department_id = p_unit AND p.month_start = p_month FOR UPDATE;
  IF coalesce(v_revision, 0) IS DISTINCT FROM p_revision THEN
    RETURN hr.roster_approval_error(409, '這張班表的編輯已在其他地方更新，請重新載入。');
  END IF;
  IF p_changes = '[]'::jsonb THEN
    DELETE FROM hr.roster_unit_plan WHERE department_id = p_unit AND month_start = p_month;
    RETURN jsonb_build_object('revision', 0);
  END IF;
  INSERT INTO hr.roster_unit_plan(department_id, month_start, changes, base_key, updated_by_employee_id)
  VALUES (p_unit, p_month, p_changes, p_keys, p_actor)
  ON CONFLICT (department_id, month_start) DO UPDATE SET revision = hr.roster_unit_plan.revision + 1, changes = excluded.changes,
    base_key = excluded.base_key, updated_by_employee_id = excluded.updated_by_employee_id, updated_at = statement_timestamp()
  RETURNING revision INTO v_revision;
  RETURN jsonb_build_object('revision', v_revision);
END;
$function$
;

CREATE FUNCTION hr.roster_unit_order_save(p_actor integer, p_unit integer, p_employees integer[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF NOT hr.roster_unit_can_submit(p_actor, p_unit) THEN
    RETURN hr.roster_approval_error(403, '只能排序目前由本人承接的單位成員。');
  END IF;
  IF coalesce(cardinality(p_employees), 0) = 0 OR cardinality(p_employees) <> (SELECT count(DISTINCT x) FROM unnest(p_employees) AS x)
    OR EXISTS (SELECT 1 FROM unnest(p_employees) AS x WHERE NOT EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE e.employee_id = x AND e.department_id = p_unit AND e.employment_status = 'active')) THEN
    RETURN hr.roster_approval_error(409, '單位成員已變更，請重新載入再排序。');
  END IF;
  INSERT INTO hr.roster_unit_order(department_id, employee_ids, updated_by_employee_id) VALUES (p_unit, p_employees, p_actor)
  ON CONFLICT (department_id) DO UPDATE SET employee_ids = excluded.employee_ids,
    updated_by_employee_id = excluded.updated_by_employee_id, updated_at = statement_timestamp();
  RETURN jsonb_build_object('saved', true);
END;
$function$
;

-- Sends the whole of a unit's roster: what hr.roster_unit_sheet_days starts from with p_changes on it. The case before it stops
-- when it was still being approved, and everyone in the roster gets a new submission. p_changes is null when 主管簽核 sends what
-- people handed in; changes kept on the sheet then stay there.
CREATE FUNCTION hr.roster_unit_sheet_send(p_actor integer, p_unit integer, p_month date, p_changes jsonb, p_base_key text,
  p_hospital_action text, p_approve_on_submit boolean, p_reason text)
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
      c->>'code' AS code,nullif(btrim(c->>'note'),'') AS note,ARRAY(
        SELECT int4range(s.first::integer,e.last::integer) FROM jsonb_array_elements_text(c->'starts') WITH ORDINALITY AS s(first,n)
        JOIN jsonb_array_elements_text(c->'ends') WITH ORDINALITY AS e(last,n) USING(n) ORDER BY s.first::integer) AS times
      FROM jsonb_array_elements(coalesce(p_changes,'[]')) AS c
    LOOP
      SELECT d.* INTO day FROM hr.roster_day AS d
        WHERE d.version_id=v AND d.employee_id=cell.employee_id AND d.work_date=cell.work_date;
      shift:=NULL;
      preset:=NULL;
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
      DELETE FROM hr.roster_day WHERE roster_day_id=day.roster_day_id;
      IF cell.kind IS NOT NULL THEN
        INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id)
          VALUES(v,cell.employee_id,cell.work_date,cell.kind,cell.code,shift,cell.note,preset) RETURNING roster_day_id INTO written;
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
            AND n.work_date=d.work_date AND n.day_kind='off' AND n.shift_code=person.code));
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

CREATE OR REPLACE FUNCTION hr.roster_approval_request(p_actor integer, p_request jsonb, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text:=p_request->>'action';
  unit_id integer;
  month_start date;
  approval_id bigint;
  submission_id bigint;
  reason text:=nullif(btrim(p_request->>'reason'),'');
  hospital_action text:=p_request->>'hospitalAction';
  result jsonb;
BEGIN
  IF p_actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  IF operation='reviewAccess' THEN RETURN jsonb_build_object('canOpen',hr.roster_review_access(p_actor)); END IF;
  IF operation='reviewCase' THEN RETURN hr.roster_review_case(p_actor,(p_request->>'caseId')::bigint); END IF;
  IF operation='reviewInbox' THEN RETURN hr.roster_review_inbox(p_actor); END IF;
  IF operation IN ('state','memberSubmit','aggregate','preview','previewActors','reviewMonth',
    'unitSheet','unitSave','unitSend','unitOrder') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','memberSubmit','aggregate','queue','reviewUnits','reviewMonth',
    'unitSheet','unitSave','unitSend','unitOrder') THEN
    IF operation='queue' AND p_request->>'month' IS NULL THEN
      month_start:=date_trunc('month',statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
    ELSE
      IF coalesce(p_request->>'month','') !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
        RETURN hr.roster_approval_error(400,'請檢查班表月份。');
      END IF;
      month_start:=((p_request->>'month')||'-01')::date;
    END IF;
    IF month_start NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' THEN
      RETURN hr.roster_approval_error(400,'請檢查班表月份。');
    END IF;
  END IF;
  IF operation IN ('detail','withdraw','approve','return','reject') THEN approval_id:=(p_request->>'caseId')::bigint; END IF;
  IF operation IN ('memberWithdraw','returnMember') THEN submission_id:=(p_request->>'submissionId')::bigint; END IF;
  IF operation='reviewUnits' THEN RETURN hr.roster_review_list(p_actor,month_start); END IF;
  IF operation='reviewMonth' THEN
    RETURN hr.roster_review_month(p_actor,unit_id,month_start,(p_request->>'caseId')::bigint);
  END IF;
  IF operation='state' THEN
    result:=hr.roster_packet_state(p_actor,unit_id,month_start,p_due_day);
    IF NOT result?'error' THEN
      result:=result||jsonb_build_object('canArrange',hr.roster_unit_can_submit(p_actor,unit_id),'order',(
        SELECT to_jsonb(o.employee_ids) FROM hr.roster_unit_order AS o WHERE o.department_id=unit_id));
    END IF;
    RETURN result;
  END IF;
  IF operation='unitSheet' THEN RETURN hr.roster_unit_sheet(p_actor,unit_id,month_start); END IF;
  IF operation='queue' THEN RETURN hr.roster_packet_queue(p_actor,month_start); END IF;
  IF operation='detail' THEN RETURN hr.roster_approval_detail(p_actor,approval_id); END IF;
  IF operation IN ('preview','previewActors') THEN
    IF NOT hr.has_system_admin_grant(p_actor) THEN RETURN hr.roster_approval_error(403,'目前身分不可預覽簽核流程。'); END IF;
    IF operation='previewActors' THEN
      RETURN jsonb_build_object('actors',coalesce((
        SELECT jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'title',i.title,'role',i.role,
          'departmentId',i.department_id,'department',i.department) ORDER BY i.name,i.id,i.department_id NULLS FIRST)
        FROM hr.approval_preview_actors(unit_id) AS i),'[]'));
    END IF;
    RETURN hr.approval_preview(unit_id,(p_request->>'initiatorId')::integer,(p_request->>'initiatorDepartmentId')::integer);
  END IF;
  IF operation='submit' THEN RETURN hr.roster_approval_error(409,'請先送出個人班表，再逐層彙整。'); END IF;
  IF operation='policy' THEN RETURN hr.roster_approval_error(409,'院級承接人由有效指派判定，處理方式由前一層決定。'); END IF;

  IF operation IN ('unitSave','unitSend') AND (
    jsonb_typeof(p_request->'changes') IS DISTINCT FROM 'array' OR jsonb_array_length(p_request->'changes')>6200
    OR (SELECT count(*)<>count(DISTINCT (c->>'employeeId',c->>'date')) FROM jsonb_array_elements(p_request->'changes') AS c)
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_request->'changes') AS c
      WHERE NOT EXISTS (SELECT 1 FROM hr.employee AS e WHERE e.employee_id=(c->>'employeeId')::integer
          AND e.department_id=unit_id AND e.employment_status='active')
        OR coalesce((c->>'date')::date NOT BETWEEN month_start AND (month_start+interval '1 month')::date-1,true)
        OR coalesce(c->>'kind','work') NOT IN ('work','off') OR (c->>'kind' IS NULL)<>(c->>'code' IS NULL)
        OR char_length(c->>'code')>12 OR char_length(c->>'note')>100
        OR jsonb_typeof(c->'starts') IS DISTINCT FROM 'array' OR jsonb_typeof(c->'ends') IS DISTINCT FROM 'array'
        OR jsonb_array_length(c->'starts')<>jsonb_array_length(c->'ends')
        OR (jsonb_array_length(c->'starts')>0)<>(c->>'kind' IS NOT DISTINCT FROM 'work')
        OR EXISTS (
          SELECT 1 FROM (
            SELECT s.first::integer AS first,e.last::integer AS last,
              lag(e.last::integer) OVER (ORDER BY s.first::integer) AS previous
            FROM jsonb_array_elements_text(c->'starts') WITH ORDINALITY AS s(first,n)
            JOIN jsonb_array_elements_text(c->'ends') WITH ORDINALITY AS e(last,n) USING(n)
          ) AS part WHERE part.first<0 OR part.last>2879 OR part.first>=part.last OR part.first<part.previous
        )
    )
  ) THEN RETURN hr.roster_approval_error(422,'班表內容或單位成員已變更，請重新載入後核對。'); END IF;
  -- 請假 and 調班 take each person's lock before the roster's.
  IF operation IN ('unitSend','aggregate') THEN
    PERFORM pg_advisory_xact_lock(7101,p.employee_id) FROM (
      SELECT e.employee_id FROM hr.employee AS e WHERE e.department_id=unit_id ORDER BY e.employee_id
    ) AS p;
  END IF;
  PERFORM pg_advisory_xact_lock(8292,1);
  IF operation='unitSave' THEN
    IF jsonb_typeof(p_request->'keys') IS DISTINCT FROM 'object' THEN
      RETURN hr.roster_approval_error(422,'班表內容或單位成員已變更，請重新載入後核對。');
    END IF;
    RETURN hr.roster_unit_sheet_save(p_actor,unit_id,month_start,(p_request->>'revision')::integer,p_request->'changes',
      p_request->'keys');
  END IF;
  IF operation='unitOrder' THEN
    RETURN hr.roster_unit_order_save(p_actor,unit_id,ARRAY(
      SELECT x::integer FROM jsonb_array_elements_text(p_request->'employeeIds') WITH ORDINALITY AS t(x,n) ORDER BY n));
  END IF;
  IF operation='unitSend' THEN
    RETURN hr.roster_unit_sheet_send(p_actor,unit_id,month_start,p_request->'changes',p_request->>'baseKey',hospital_action,
      p_request->'approveOnSubmit'='true'::jsonb,reason);
  END IF;
  IF operation='memberSubmit' THEN
    RETURN hr.roster_member_submit(p_actor,unit_id,(p_request->>'employeeId')::integer,month_start,
      (p_request->>'revision')::integer,p_due_day);
  END IF;
  IF operation='memberWithdraw' THEN RETURN hr.roster_member_withdraw(p_actor,submission_id); END IF;
  IF operation='aggregate' THEN
    IF p_request->>'scope' IS DISTINCT FROM 'unit' THEN
      RETURN hr.roster_approval_error(409,'班表已改為逐單位簽核，請重新整理。');
    END IF;
    RETURN hr.roster_unit_submit(p_actor,unit_id,month_start,p_due_day,hospital_action,p_request->>'batchKey',
      p_request->'approveOnSubmit'='true'::jsonb,reason);
  END IF;
  IF operation='returnMember' THEN RETURN hr.roster_packet_return_member(p_actor,submission_id,reason); END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='aggregate') THEN
      RETURN hr.roster_packet_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='unit') THEN
      RETURN hr.roster_unit_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_identity_switch_request(p_login bytea, p_switch bytea, p_request jsonb, p_due_day integer, p_hospital_only boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operator integer;
  target_id integer;
  target jsonb;
  current_switch hr.admin_identity_switch%ROWTYPE;
  original_expiry timestamptz;
  operation text:=p_request->>'action';
  period date;
  result jsonb;
  writes boolean:=operation IN ('start','stop','saveDraft','memberSubmit','memberWithdraw','aggregate',
    'withdraw','approve','return','reject','returnMember','correctionSubmit','correctionWithdraw','approvalReview',
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline','overtimeSubmit','overtimeWithdraw',
    'unitSave','unitSend','unitOrder');
BEGIN
  IF writes THEN
    SELECT s.expires_at INTO original_expiry FROM hr.line_login_session AS s
    WHERE s.token_hash=p_login AND s.expires_at>clock_timestamp() FOR UPDATE;
  END IF;
  SELECT i.employee_id INTO operator FROM hr.line_login_identity(p_login) AS i;
  IF operator IS NULL OR (writes AND original_expiry IS NULL) THEN
    RETURN hr.roster_approval_error(401,'請重新登入。');
  END IF;
  IF operation='stop' THEN
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login
      AND operator_employee_id=operator AND ended_at IS NULL;
    RETURN jsonb_build_object('ended',true);
  END IF;
  IF writes THEN
    PERFORM 1 FROM hr.system_admin_grant AS g WHERE g.employee_id=operator AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(403,'此操作限系統管理者。'); END IF;
  ELSIF NOT hr.has_system_admin_grant(operator) THEN
    RETURN hr.roster_approval_error(403,'此功能限系統管理者。');
  END IF;

  IF operation='targets' THEN
    RETURN jsonb_build_object('people',coalesce((SELECT jsonb_agg(person ORDER BY (person->>'canReview')::boolean DESC,e.employee_no)
      FROM hr.employee AS e CROSS JOIN LATERAL hr.admin_switch_person(e.employee_id) AS p(person)
      WHERE e.employee_id<>operator AND person IS NOT NULL AND (NOT p_hospital_only OR EXISTS (
        SELECT 1 FROM hr.roster_approval_path(e.department_id) WHERE department_id=1
      ))),'[]'));
  END IF;

  IF operation='start' THEN
    target_id:=(p_request->>'employeeId')::integer;
    target:=hr.admin_switch_person(target_id);
    IF target IS NULL OR target_id=operator OR (p_hospital_only AND NOT EXISTS (
      SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
      WHERE e.employee_id=target_id AND p.department_id=1
    )) THEN RETURN hr.roster_approval_error(404,'找不到可切換的在職員工。'); END IF;
    IF p_switch IS NULL OR octet_length(p_switch)<>32 OR p_switch=p_login OR original_expiry<=clock_timestamp() THEN
      RETURN hr.roster_approval_error(400,'切換工作階段無效，請重試。');
    END IF;
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login AND ended_at IS NULL;
    INSERT INTO hr.admin_identity_switch(operator_employee_id,target_employee_id,login_hash,switch_hash,expires_at)
    VALUES(operator,target_id,p_login,p_switch,original_expiry) RETURNING * INTO current_switch;
    RETURN jsonb_build_object('switchId',current_switch.switch_id::text,'person',target,'expiresAt',original_expiry);
  END IF;

  SELECT s.* INTO current_switch FROM hr.admin_identity_switch AS s WHERE s.switch_hash=p_switch AND s.login_hash=p_login
    AND s.operator_employee_id=operator AND s.ended_at IS NULL AND s.expires_at>clock_timestamp();
  target:=hr.admin_switch_person(current_switch.target_employee_id);
  IF current_switch.switch_id IS NULL OR target IS NULL OR (p_hospital_only AND NOT EXISTS (
    SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
    WHERE e.employee_id=current_switch.target_employee_id AND p.department_id=1
  )) THEN
    RETURN hr.roster_approval_error(409,'驗收身分已結束，請切回本人。');
  END IF;
  IF operation='status' THEN RETURN jsonb_build_object('switchId',current_switch.switch_id::text,
    'person',target,'expiresAt',current_switch.expires_at); END IF;
  IF operation='workspace' THEN
    RETURN hr.admin_switch_workspace(current_switch.target_employee_id,(p_request->>'unitId')::integer,p_hospital_only);
  END IF;
  IF operation IN ('draft','unitView') THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
    result:=CASE operation
      WHEN 'draft' THEN hr.admin_switch_draft(current_switch.target_employee_id,(p_request->>'unitId')::integer,period,p_hospital_only)
      ELSE hr.roster_unit_view(current_switch.target_employee_id,(p_request->>'unitId')::integer,period) END;
    RETURN coalesce(result,hr.roster_approval_error(404,'找不到可查看的排班單位。'));
  END IF;
  IF operation='attendance' THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查打卡紀錄月份。');
    END IF;
    RETURN hr.attendance_month(current_switch.target_employee_id,((p_request->>'month')||'-01')::date);
  END IF;
  IF operation='unitAttendance' THEN
    RETURN hr.unit_attendance(current_switch.target_employee_id,p_request);
  END IF;
  IF operation IN ('corrections','correctionRoute','correctionCase') THEN
    RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase','swapPeople','swapDates','swapQuote') THEN
    RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('overtimes','overtimeQuote','overtimeRoute','overtimeCase') THEN
    RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('approvalInbox','approvalCase') THEN
    RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation='homeAttention' THEN
    RETURN hr.home_attention_counts(current_switch.target_employee_id,NULL,p_due_day);
  END IF;
  IF operation='homeAttentionItems' THEN
    IF coalesce(p_request->>'card','') NOT IN ('corrections','leave','overtime','roster') THEN
      RETURN hr.roster_approval_error(400,'找不到這項功能的待處理事項。');
    END IF;
    RETURN jsonb_build_object('items',coalesce(hr.home_attention_items(current_switch.target_employee_id,NULL,
      p_due_day,p_request->>'card')->(p_request->>'card'),'[]'::jsonb));
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase','reviewInbox','unitSheet') THEN
    RETURN hr.roster_approval_request(current_switch.target_employee_id,p_request,p_due_day);
  END IF;
  IF writes THEN
    IF p_request->>'switchId' IS DISTINCT FROM current_switch.switch_id::text THEN
      RETURN hr.roster_approval_error(409,'驗收身分已變更，請重新載入再操作。');
    END IF;
    IF operation IN ('correctionSubmit','correctionWithdraw') THEN
      RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline') THEN
      RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('overtimeSubmit','overtimeWithdraw') THEN
      RETURN hr.overtime_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation='approvalReview' THEN
      RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    RETURN hr.admin_switch_write(current_switch,p_request,p_due_day);
  END IF;
  RETURN hr.roster_approval_error(400,'無法執行此驗收操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422,'驗收操作資料格式有誤。');
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_switch_write(p_switch hr.admin_identity_switch, p_request jsonb, p_due_day integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operation text:=p_request->>'action';
  unit integer:=(p_request->>'unitId')::integer;
  period date;
  employee integer:=(p_request->>'employeeId')::integer;
  approval_case bigint:=(p_request->>'caseId')::bigint;
  submission bigint:=(p_request->>'submissionId')::bigint;
  version bigint;
  dates date[];
  result jsonb;
  last_case_event bigint;
  last_member_event bigint;
  audit bigint;
BEGIN
  IF p_request ? 'month' THEN
    IF (p_request->>'month') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
  END IF;
  IF operation='saveDraft' THEN
    dates:=ARRAY(SELECT v::date FROM jsonb_array_elements_text(p_request->'dates') AS v);
    result:=hr.roster_draft_save(p_switch.target_employee_id,unit,employee,period,(p_request->>'revision')::integer,
      dates,p_request->>'kind',ARRAY(SELECT v::integer FROM jsonb_array_elements_text(p_request->'starts') AS v),
      ARRAY(SELECT v::integer FROM jsonb_array_elements_text(p_request->'ends') AS v),
      p_request->>'code',p_request->>'note',coalesce((p_request->>'legacy')::boolean,false));
    IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='P7140',MESSAGE=result::text; END IF;
    IF p_request->>'kind' IS NULL THEN operation:='deleteDraft'; END IF;
    SELECT v.version_id INTO STRICT version FROM hr.roster_version AS v
    WHERE v.department_id=unit AND v.month_start=period AND v.status='draft';
  ELSE
    -- As in hr.roster_approval_request, people's locks come before the roster's.
    IF operation IN ('unitSend','aggregate') THEN
      PERFORM pg_advisory_xact_lock(7101,p.employee_id) FROM (
        SELECT e.employee_id FROM hr.employee AS e WHERE e.department_id=unit ORDER BY e.employee_id
      ) AS p;
    END IF;
    -- The approval dispatcher uses this same lock for every write, so event IDs added below belong to this operation.
    PERFORM pg_advisory_xact_lock(8292,1);
    SELECT coalesce(max(event_id),0) INTO last_case_event FROM hr.roster_approval_event;
    SELECT coalesce(max(event_id),0) INTO last_member_event FROM hr.roster_member_submission_event;
    result:=hr.roster_approval_request(p_switch.target_employee_id,p_request,p_due_day);
    IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='P7140',MESSAGE=result::text; END IF;
    approval_case:=coalesce((result->>'caseId')::bigint,approval_case);
    submission:=coalesce((result->>'submissionId')::bigint,submission);
    IF approval_case IS NOT NULL THEN
      SELECT v.department_id,v.month_start,v.version_id INTO STRICT unit,period,version
      FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=approval_case;
    ELSIF submission IS NOT NULL THEN
      SELECT m.department_id,m.month_start,m.version_id,m.employee_id INTO STRICT unit,period,version,employee
      FROM hr.roster_member_submission AS m WHERE m.submission_id=submission;
    END IF;
  END IF;

  INSERT INTO hr.admin_identity_switch_action(switch_id,action,department_id,month_start,employee_id,affected_dates,
    roster_version_id,member_submission_id,case_id)
  VALUES(p_switch.switch_id,operation,unit,period,employee,dates,version,submission,approval_case)
  RETURNING action_id INTO audit;

  UPDATE hr.roster_approval_event SET identity_switch_action_id=audit WHERE event_id>last_case_event
    AND actor_id=p_switch.target_employee_id AND created_at=statement_timestamp() AND identity_switch_action_id IS NULL;
  UPDATE hr.roster_member_submission_event SET identity_switch_action_id=audit WHERE event_id>last_member_event
    AND actor_id=p_switch.target_employee_id AND created_at=statement_timestamp() AND identity_switch_action_id IS NULL;
  RETURN result;
EXCEPTION WHEN SQLSTATE 'P7140' THEN
  RETURN SQLERRM::jsonb;
END;
$function$
;

-- 主管簽核 sends what people handed in, together with the rest of the unit's roster.
CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer, p_unit integer, p_month date, p_due_day integer, p_hospital_action text, p_batch_key text, p_approve_on_submit boolean, p_approval_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  stage jsonb;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出目前由本人承接的單位班表。');
  END IF;
  stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
  IF NOT (stage->>'canSubmit')::boolean THEN
    RETURN hr.roster_approval_error(409,coalesce(stage->>'reason','目前沒有可送出的個人班表。'));
  END IF;
  IF p_batch_key IS NOT NULL AND p_batch_key IS DISTINCT FROM stage->>'batchKey' THEN
    RETURN hr.roster_approval_error(409,'這批可送出的班表已變更，請重新載入後確認。');
  END IF;
  IF p_approve_on_submit AND p_batch_key IS NULL THEN
    RETURN hr.roster_approval_error(409,'目前的簽核人或送出條件已變更，請重新載入後確認。');
  END IF;
  RETURN hr.roster_unit_sheet_send(p_actor,p_unit,p_month,NULL,stage->>'batchKey',p_hospital_action,p_approve_on_submit,
    p_approval_reason);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) FILTER (WHERE status<>'leave') AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received FROM members
  ), batch AS (
    -- What people handed in since; a case returned or taken back can be sent again as it is.
    SELECT count(*) FILTER (WHERE s.source='member') AS handed_in,count(*) FILTER (WHERE s.source='case') AS in_case,
      min(s.base_key) AS batch_key
    FROM hr.roster_unit_sheet_days(p_unit,p_month) AS s
  ), latest_case AS (
    SELECT a.case_id,v.status FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.department_id=p_unit AND v.month_start=p_month
    ORDER BY v.version_no DESC LIMIT 1
  ), route AS (
    SELECT owner.department_id, r.lower_steps, r.hospital_person,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,batch.batch_key,route.hospital_person,route.reason AS route_reason,
      CASE WHEN batch.handed_in=0 AND latest_case.status IN ('returned','withdrawn') THEN batch.in_case ELSE batch.handed_in END AS available,
      route.department_id=1 AND jsonb_array_length(route.lower_steps)=0 AS hospital_sender,
      route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN batch.handed_in=0 AND NOT coalesce(latest_case.status IN ('submitted','returned','withdrawn'),false) AND NOT EXISTS(SELECT 1 FROM hr.roster_version
          WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN '目前沒有可送出的個人班表。'
      END AS reason
    FROM progress CROSS JOIN batch CROSS JOIN route LEFT JOIN latest_case ON true
  ), result AS (
    SELECT *,available>0 AND reason IS NULL AS can_submit
    FROM stage
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status='submitted' AND available=0 THEN status WHEN can_submit AND status IS DISTINCT FROM 'returned' THEN 'ready'
      WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      WHEN EXISTS(SELECT 1 FROM hr.roster_version
        WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN 'effective'
      ELSE 'draft' END,
    'canSubmit',can_submit,'batchSize',available,'batchKey',CASE WHEN can_submit THEN batch_key END,
    'canApproveOnSubmit',can_submit AND coalesce(hospital_sender,false),
    -- Sending replaces the case still being approved.
    'replaces',coalesce(status='submitted',false),'hospitalSender',coalesce(hospital_sender,false),'routeReason',route_reason,
    'needsHospitalAction',coalesce(needs_choice,false),'reason',reason,
    'hospitalRecipient',CASE WHEN needs_choice THEN (
      SELECT jsonb_build_object('employee',e.name,'title',j.name)
      FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employee_id=hospital_person
    ) END)
  FROM result
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v hr.roster_version%ROWTYPE;
  sender integer;
  issue text;
BEGIN
  SELECT rv.* INTO STRICT v FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS rv USING(version_id) WHERE a.case_id=p_case;
  PERFORM hr.roster_month_workflow_lock(v.month_start);
  IF p_action='withdraw' THEN
    SELECT submitted_by INTO sender FROM hr.roster_approval_case WHERE case_id=p_case;
    IF NOT hr.roster_approval_can_withdraw(p_actor,p_case) OR sender<>p_actor THEN
      RETURN hr.roster_approval_error(409,'案件已有後續簽核或目前身分不可取回。');
    END IF;
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=v.version_id;
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(p_case,p_actor,'withdraw');
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action='reject' THEN RETURN hr.roster_approval_error(422,'需要補正時請退回單位班表。'); END IF;
  IF p_action='approve' AND v.status='submitted' AND EXISTS(
    SELECT 1 FROM hr.roster_review_pending(p_actor,v.month_start) AS pending WHERE pending.case_id=p_case
  ) THEN
    issue:=hr.roster_packet_issue(p_case);
    IF issue IS NOT NULL THEN RETURN hr.roster_approval_error(422,issue); END IF;
    -- 請假 asked for while the roster was being approved, on a shift it changes.
    SELECT e.name||' '||to_char((p->>'date')::date,'FMMM/FMDD')||'：'||(p->>'message')||'，請退回後調整。' INTO issue
    FROM jsonb_array_elements(hr.roster_unit_sheet_check(v.version_id)) AS p
    JOIN hr.employee AS e ON e.employee_id=(p->>'employeeId')::integer WHERE p->>'kind'='leave' LIMIT 1;
    IF issue IS NOT NULL THEN RETURN hr.roster_approval_error(422,issue); END IF;
  END IF;
  RETURN hr.roster_approval_review(p_actor,p_case,p_action,p_position,p_reason,p_hospital_action);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_approval_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
  v hr.roster_version%ROWTYPE;
  step hr.roster_approval_step%ROWTYPE;
  terminal hr.roster_approval_step%ROWTYPE;
  needs_choice boolean;
  combined boolean:=false;
  last_approval boolean;
  problem text;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到班表簽核案件。'); END IF;
  SELECT * INTO v FROM hr.roster_version WHERE version_id=a.version_id FOR UPDATE;
  IF v.status <> 'submitted' THEN
    RETURN hr.roster_approval_error(409,CASE WHEN EXISTS(SELECT 1 FROM hr.roster_approval_event WHERE case_id=p_case AND action='replace')
      THEN '這份班表已由新版取代，請改看最新的一份。' ELSE '案件已處理，請重新載入。' END);
  END IF;
  IF p_action='withdraw' THEN
    IF NOT hr.roster_approval_can_withdraw(p_actor,p_case) THEN
      RETURN hr.roster_approval_error(409,'案件已有簽核動作、上層引用，或目前身分不可取回。');
    END IF;
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,true);
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES (p_case,p_actor,'withdraw');
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;

  SELECT * INTO step FROM hr.roster_approval_step
  WHERE case_id=p_case AND action='approve' AND status='waiting' ORDER BY position LIMIT 1;
  IF NOT FOUND OR step.position IS DISTINCT FROM p_position THEN
    RETURN hr.roster_approval_error(409,'目前簽核關卡已變更。');
  END IF;
  IF step.employee_id IS DISTINCT FROM p_actor OR NOT hr.roster_approval_step_active(step.employee_id,step.department_ids,step.hospital_role) THEN
    RETURN hr.roster_approval_error(403,'目前身分不可執行此關簽核。');
  END IF;
  IF a.block_reason IS NOT NULL THEN RETURN hr.roster_approval_error(409,a.block_reason); END IF;
  IF p_action IN ('return','reject') THEN
    IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422,'請填寫處理原因，最多 500 字。');
    END IF;
    UPDATE hr.roster_approval_step SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END
      WHERE case_id=p_case AND position=step.position;
    UPDATE hr.roster_version SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END WHERE version_id=v.version_id;
    -- A unit's roster goes back to its sender whole, not to people's drafts.
    IF a.workflow_mode<>'unit' THEN PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,p_action='return'); END IF;
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason) VALUES(p_case,step.position,p_actor,p_action,p_reason);
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action IS DISTINCT FROM 'approve' THEN
    RETURN hr.roster_approval_error(400,'請檢查班表簽核動作。');
  END IF;

  IF EXISTS (
    SELECT 1 FROM hr.roster_approval_dependency AS d
    JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id JOIN hr.roster_version AS cv USING(version_id)
    WHERE d.parent_case_id=p_case AND cv.status NOT IN ('submitted','effective')
  ) THEN RETURN hr.roster_approval_error(409,'下層班表已退回或失效，請退回本案並重新送出。'); END IF;

  needs_choice:=hr.roster_approval_needs_hospital_action(p_case,step.position);
  IF needs_choice THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    SELECT * INTO STRICT terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='decide';
    combined:=p_hospital_action='approve' AND terminal.employee_id IS NOT DISTINCT FROM p_actor;
    IF combined AND NOT hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
      RETURN hr.roster_approval_error(409,'院級承接指派已失效，請由管理者處理。');
    END IF;
    last_approval:=p_hospital_action='notify' OR combined;
  ELSE
    IF p_hospital_action IS NOT NULL THEN
      RETURN hr.roster_approval_error(422,'院級動作由院級前一關於核准時決定。');
    END IF;
    last_approval:=NOT EXISTS (SELECT 1 FROM hr.roster_approval_step WHERE case_id=p_case
      AND action IN ('approve','decide') AND status='waiting' AND position>step.position);
  END IF;

  IF last_approval THEN
    IF EXISTS (
      SELECT 1 FROM hr.roster_approval_dependency AS d JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id
      JOIN hr.roster_version AS cv USING(version_id) WHERE d.parent_case_id=p_case AND cv.status<>'effective'
    ) THEN RETURN hr.roster_approval_error(409,'下層班表尚待生效，請完成下層簽核後再處理。'); END IF;
    problem:=hr.roster_approval_version_issue(v.version_id);
    IF problem IS NOT NULL THEN RETURN hr.roster_approval_error(422,problem); END IF;
  END IF;

  UPDATE hr.roster_approval_step SET status='approved' WHERE case_id=p_case AND position=step.position;
  IF needs_choice THEN
    UPDATE hr.roster_approval_step SET action=p_hospital_action,
      status=CASE WHEN combined THEN 'approved' ELSE status END,
      department_ids=CASE WHEN combined THEN department_ids || step.department_ids ELSE department_ids END
    WHERE case_id=p_case AND position=terminal.position;
    IF p_hospital_action='approve' AND terminal.employee_id IS NULL THEN
      UPDATE hr.roster_approval_case SET block_reason='院級簽核人待分派，已列入管理者待處理。' WHERE case_id=p_case;
    END IF;
  END IF;
  INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason)
    VALUES (p_case,CASE WHEN combined THEN terminal.position ELSE step.position END,p_actor,'approve',p_reason);

  IF last_approval THEN
    IF a.workflow_mode='unit' THEN PERFORM hr.roster_unit_carry_effective(v.version_id); END IF;
    UPDATE hr.roster_version SET status='superseded' WHERE department_id=v.department_id AND month_start=v.month_start AND status='effective';
    UPDATE hr.roster_version SET status='effective',effective_at=statement_timestamp() WHERE version_id=v.version_id;
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(p_case,p_actor,'effective');
    SELECT * INTO terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='notify';
    IF FOUND THEN
      IF hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
        UPDATE hr.roster_approval_step SET status='notified' WHERE case_id=p_case AND position=terminal.position;
        INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES (p_case,terminal.position,p_actor,'notify');
      ELSE
        UPDATE hr.roster_approval_case SET block_reason='院級知會待處理，班表已生效。' WHERE case_id=p_case;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('caseId',p_case::text,'effective',last_approval);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_packet_return_member(p_actor integer, p_submission bigint, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  m hr.roster_member_submission%ROWTYPE;
BEGIN
  SELECT * INTO m FROM hr.roster_member_submission WHERE submission_id=p_submission;
  IF NOT FOUND OR NOT hr.roster_unit_can_submit(p_actor,m.department_id) THEN
    RETURN hr.roster_approval_error(404,'找不到可退回的個人班表。');
  END IF;
  PERFORM hr.roster_month_workflow_lock(m.month_start);
  SELECT * INTO STRICT m FROM hr.roster_member_submission WHERE submission_id=p_submission FOR UPDATE;
  IF m.status<>'submitted' OR EXISTS (
    SELECT 1 FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
    JOIN hr.roster_version AS v USING(version_id) WHERE link.submission_id=p_submission AND v.status IN ('submitted','effective','superseded')
  ) OR EXISTS (
    SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=m.department_id AND v.month_start=m.month_start AND v.status='effective' AND d.employee_id=m.employee_id
  ) THEN
    RETURN hr.roster_approval_error(409,'個人班表已異動或已納入彙整。');
  END IF;
  IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
    RETURN hr.roster_approval_error(422,'請填寫退回原因，最多 500 字。');
  END IF;
  IF hr.roster_member_is_aggregated(p_submission) THEN
    -- Out of a unit's roster that was returned or taken back: the person goes on from what it had for them.
    PERFORM hr.roster_approval_open_draft(m.version_id,p_actor,false);
    DELETE FROM hr.roster_day AS d USING hr.roster_version AS v WHERE v.version_id=d.version_id AND v.department_id=m.department_id
      AND v.month_start=m.month_start AND v.status='draft' AND d.employee_id=m.employee_id;
    PERFORM hr.roster_copy_version_days(m.version_id,v.version_id,ARRAY(SELECT DISTINCT d.employee_id FROM hr.roster_day AS d
        WHERE d.version_id=m.version_id AND d.employee_id<>m.employee_id))
      FROM hr.roster_version AS v WHERE v.department_id=m.department_id AND v.month_start=m.month_start AND v.status='draft';
  END IF;
  UPDATE hr.roster_member_submission SET status='returned' WHERE submission_id=p_submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action,reason)
    VALUES(p_submission,p_actor,'return',p_reason);
  RETURN jsonb_build_object('submissionId',p_submission::text);
END;
$function$
;

-- A submission once in a unit's case is the sender's from then on, whatever became of the case.
CREATE OR REPLACE FUNCTION hr.roster_member_is_aggregated(p_submission bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_case_member AS m
    WHERE m.submission_id=p_submission
  )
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
  ), sources AS (
    SELECT DISTINCT ON (t.employee_id,t.work_date) t.employee_id,t.work_date,jsonb_build_object(
      'caseId',t.case_id::text,'kind',t.kind,'people',t.people,
      'reviewers',coalesce((SELECT jsonb_agg(s.employee_id ORDER BY s.position) FROM hr.approval_case_step AS s
        WHERE s.case_id=t.case_id AND s.status IN ('approved','notified') AND s.employee_id IS NOT NULL),'[]'::jsonb)
    ) AS source
    FROM (
      SELECT a.case_id,a.closed_at,'swap'::text AS kind,jsonb_build_array(w.employee_id,w.target_employee_id) AS people,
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
    coalesce((SELECT jsonb_agg(d.day||jsonb_build_object('effective',s.status='effective')
        ||CASE WHEN s.status='effective' AND src.source IS NOT NULL THEN jsonb_build_object('source',src.source)
          ELSE '{}'::jsonb END
        ORDER BY d.day->>'date',s.employee_id)
      FROM selected AS s
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(s.version_id,s.employee_id)) AS d(day)
      LEFT JOIN sources AS src ON src.employee_id=s.employee_id AND src.work_date=(d.day->>'date')::date
      WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7),'[]')
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_view(p_actor integer, p_unit integer, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH member AS (
    SELECT 1 FROM hr.employee AS e JOIN hr.department AS d USING (department_id)
    WHERE e.employee_id=p_actor AND e.department_id=p_unit AND e.employment_status='active' AND d.is_active
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
  ), people AS (
    SELECT e.employee_id, e.employee_no, e.name, t.name AS job_title
    FROM member CROSS JOIN hr.employee AS e LEFT JOIN hr.job_title AS t USING (job_title_id)
    WHERE e.department_id=p_unit AND e.employment_status='active'
  )
  SELECT jsonb_build_object(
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
  FROM member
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
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
        JOIN hr.roster_version AS v USING(version_id) WHERE link.submission_id=r.submission_id AND v.status IN ('submitted','effective','superseded'))
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY array_position((SELECT o.employee_ids FROM hr.roster_unit_order AS o WHERE o.department_id=p_unit),r.employee_id),
    r.employee_no,r.employee_id) FROM roster AS r),'[]'),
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

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'changes',changes,
    'longLeaves',hr.long_leaves(ARRAY(SELECT (m->>'employeeId')::integer FROM jsonb_array_elements(members) AS m),
      p_month,(p_month+interval '1 month')::date-1,true),
    'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_approval_card(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT hr.roster_approval_card_before_packets(p_actor,p_case) ||
    CASE WHEN a.workflow_mode='aggregate' THEN jsonb_build_object(
      'workflowMode','aggregate','canReturn',hr.roster_packet_can_return(p_actor,p_case),
      'canWithdraw',hr.roster_packet_can_withdraw(p_actor,p_case),'needsHospitalAction',false,
      'canReview',hr.roster_packet_can_return(p_actor,p_case) AND EXISTS(
        SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
          AND s.status='waiting' AND s.action='approve' AND 1=ANY(s.department_ids)
      )) WHEN a.workflow_mode='unit' THEN jsonb_build_object('workflowMode','unit','replaced',EXISTS(
        SELECT 1 FROM hr.roster_approval_event AS e WHERE e.case_id=p_case AND e.action='replace')) ELSE '{}' END
  FROM hr.roster_approval_case AS a WHERE a.case_id=p_case
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_planned_leave(p_employee integer, p_code text, p_at timestamp with time zone)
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
    WHERE CASE p.status
        -- A unit's roster sent again counts the days it adds to the one in force, also while it is back with its sender.
        WHEN 'submitted' THEN true
        WHEN 'draft' THEN ((p.department_id = p.unit_id AND p.month_start >= date_trunc('month', p.today)::date)
            OR EXISTS (SELECT 1 FROM hr.roster_member_submission AS s
              WHERE s.version_id = p.version_id AND s.employee_id = p.employee_id AND s.status = 'submitted'))
          AND NOT EXISTS (
            SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d ON d.version_id = v.version_id
            WHERE v.department_id = p.department_id AND v.month_start = p.month_start AND v.status = 'effective'
              AND d.employee_id = p.employee_id)
        WHEN 'returned' THEN EXISTS (SELECT 1 FROM hr.roster_member_submission AS s
          WHERE s.version_id = p.version_id AND s.employee_id = p.employee_id AND s.status = 'submitted')
        WHEN 'withdrawn' THEN EXISTS (SELECT 1 FROM hr.roster_member_submission AS s
          WHERE s.version_id = p.version_id AND s.employee_id = p.employee_id AND s.status = 'submitted')
        ELSE false END
      AND NOT EXISTS (SELECT 1 FROM charged AS c WHERE c.work_date = p.work_date)
      AND NOT EXISTS (
        SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = p.employee_id AND l.by_day AND a.status = 'approved'
          AND NOT isempty(hr.leave_taken(l, p.work_date)))
  )
  SELECT (SELECT count(*) FROM charged), (SELECT count(*) FROM charged_before), (SELECT count(*) FROM kept)
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_swap_changes(p_days jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 特休假, 補休假 and 預約休 are the person's own and do not go to the colleague, whose day becomes 一般休假.
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', CASE WHEN theirs.day->>'kind' = 'off' AND theirs.day->>'code' IN ('AL', 'CL', 'RQ')
        THEN theirs.day || (SELECT jsonb_build_object('code', t.code, 'name', t.name, 'shiftTypeId', t.shift_type_id)
          FROM hr.roster_shift_type AS t WHERE t.department_id IS NULL AND t.kind = 'off' AND t.code = 'R')
        ELSE theirs.day END) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$function$
;

CREATE OR REPLACE FUNCTION hr.approval_updates(p_employee integer, p_since timestamp with time zone)
 RETURNS TABLE(event_key text, recipient_id integer, page text, case_id bigint, happened_at timestamp with time zone, applicant text, unit text, submitted_at timestamp with time zone, item jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH since AS (
    -- Nothing from before the notices began.
    SELECT greatest(p_since, TIMESTAMPTZ '2026-12-23 20:40:00+08') AS at
  ), cases AS (
    SELECT DISTINCT ON (a.case_id) a.case_id, a.case_type, a.employee_id, a.department_id, a.submitted_at,
      e.event_id, e.action, e.actor_id, e.created_at, e.reason
    FROM hr.approval_case AS a JOIN hr.approval_case_event AS e ON e.case_id = a.case_id
    WHERE (p_employee IS NULL OR a.employee_id = p_employee) AND e.created_at > (SELECT s.at FROM since AS s)
      AND e.action IN ('confirm', 'decline', 'approve', 'return', 'reject', 'effective')
      AND a.status NOT IN ('withdrawn', 'cancelled')
      AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
    ORDER BY a.case_id, e.event_id DESC
  ), case_updates AS (
    SELECT format('progress:case:%s:%s', c.case_id, c.event_id) AS event_key, c.employee_id AS recipient_id,
      CASE c.case_type WHEN 'punch_correction' THEN 'corrections' WHEN 'overtime_correction' THEN 'corrections'
        WHEN 'overtime' THEN 'overtime' WHEN 'profile_change' THEN 'profile' ELSE 'leave' END AS page,
      c.case_type AS kind, c.case_id, c.department_id, c.submitted_at, c.created_at,
      CASE c.action WHEN 'confirm' THEN 'confirmed' WHEN 'decline' THEN 'declined' WHEN 'approve' THEN 'progress'
        WHEN 'return' THEN 'returned' WHEN 'reject' THEN 'rejected' ELSE 'approved' END AS state,
      CASE WHEN c.action = 'approve' THEN (SELECT count(*) FROM hr.approval_case_event AS e
        WHERE e.case_id = c.case_id AND e.action = 'approve') END AS step,
      CASE WHEN c.action IN ('confirm', 'approve') THEN (
        SELECT p.name FROM hr.approval_case_step AS s JOIN hr.employee AS p ON p.employee_id = s.employee_id
        WHERE s.case_id = c.case_id AND s.status = 'waiting' AND s.action IN ('confirm', 'approve')
        ORDER BY s.position LIMIT 1) END AS next,
      CASE WHEN c.action IN ('decline', 'return', 'reject') THEN c.reason END AS reason,
      CASE c.case_type WHEN 'punch_correction' THEN format('/corrections?case=%s', c.case_id)
        WHEN 'overtime_correction' THEN format('/corrections?case=%s', c.case_id)
        WHEN 'overtime' THEN format('/overtime?case=%s', c.case_id) WHEN 'profile_change' THEN '/profile'
        ELSE format('/leave?case=%s', c.case_id) END AS path,
      -- What the cards of 主管簽核 show, without who and when.
      coalesce(CASE c.case_type WHEN 'punch_correction' THEN hr.punch_correction_card(c.case_id)
          WHEN 'overtime_correction' THEN hr.overtime_correction_card(c.case_id)
          WHEN 'leave' THEN hr.leave_request_card(c.case_id) WHEN 'leave_cancel' THEN hr.leave_cancel_card(c.case_id)
          WHEN 'shift_swap' THEN hr.shift_swap_card(c.case_id) WHEN 'overtime' THEN hr.overtime_card(c.case_id)
          ELSE hr.profile_change_card(c.case_id) END
        - ARRAY['caseId', 'applicant', 'employeeNo', 'unit', 'submittedAt', 'closedAt', 'status', 'blockReason'],
        '{}'::jsonb) AS details
    FROM cases AS c WHERE c.actor_id <> c.employee_id
  ), units AS (
    -- A unit's roster, for the manager who sent it.
    SELECT DISTINCT ON (a.case_id) a.case_id, a.submitted_by, a.submitted_at, v.department_id, v.month_start,
      e.event_id, e.action, e.actor_id, e.created_at, e.reason
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v ON v.version_id = a.version_id
    JOIN hr.roster_approval_event AS e ON e.case_id = a.case_id
    WHERE (p_employee IS NULL OR a.submitted_by = p_employee) AND e.created_at > (SELECT s.at FROM since AS s)
      AND e.action IN ('approve', 'return', 'reject', 'effective') AND v.status NOT IN ('draft', 'withdrawn')
      AND (v.status NOT IN ('returned', 'rejected') OR NOT EXISTS (
        SELECT 1 FROM hr.roster_approval_case AS n JOIN hr.roster_version AS w ON w.version_id = n.version_id
        WHERE n.case_id > a.case_id AND w.department_id = v.department_id AND w.month_start = v.month_start
          AND w.status <> 'withdrawn'))
    ORDER BY a.case_id, e.event_id DESC
  ), unit_updates AS (
    SELECT format('progress:roster:%s:%s', u.case_id, u.event_id), u.submitted_by, 'approvals', 'roster_unit', u.case_id,
      u.department_id, u.submitted_at, u.created_at,
      CASE u.action WHEN 'approve' THEN 'progress' WHEN 'return' THEN 'returned' WHEN 'reject' THEN 'rejected'
        ELSE 'effective' END,
      CASE WHEN u.action = 'approve' THEN (SELECT count(*) FROM hr.roster_approval_event AS e
        WHERE e.case_id = u.case_id AND e.action = 'approve') END,
      CASE WHEN u.action = 'approve' THEN (
        SELECT p.name FROM hr.roster_approval_step AS s JOIN hr.employee AS p ON p.employee_id = s.employee_id
        WHERE s.case_id = u.case_id AND s.status = 'waiting' AND s.action = 'approve' ORDER BY s.position LIMIT 1) END,
      CASE WHEN u.action IN ('return', 'reject') THEN u.reason END,
      format('/approvals?month=%s&case=%s', to_char(u.month_start, 'YYYY-MM'), u.case_id),
      jsonb_build_object('month', to_char(u.month_start, 'YYYY-MM'), 'units', coalesce((
        SELECT jsonb_agg(d.name ORDER BY d.sort_order, d.department_id) FROM hr.roster_review_case_units(u.case_id) AS cu
        JOIN hr.department AS d ON d.department_id = cu.unit_id), '[]'::jsonb))
    FROM units AS u WHERE u.actor_id <> u.submitted_by
  ), members AS (
    -- A person's own roster, as last sent for the month: returned, or in the unit's roster that was sent or took effect.
    -- The manager who sent the unit's hears of it above.
    SELECT m.submission_id, m.employee_id, m.department_id, m.month_start, m.submitted_at, x.*
    FROM hr.roster_member_submission AS m
    CROSS JOIN LATERAL (
      (SELECT 'r' || e.event_id AS event_id, 'returned' AS state, e.actor_id, e.created_at, e.reason
        FROM hr.roster_member_submission_event AS e
        WHERE m.status = 'returned' AND e.submission_id = m.submission_id AND e.action = 'return'
        ORDER BY e.event_id DESC LIMIT 1)
      UNION ALL
      -- A roster sent again is news only to those whose days changed: from what was sent before it, or was in force.
      SELECT last.event_id, last.state, last.actor_id, last.created_at, NULL
      FROM (SELECT e.event_id::text, CASE e.action WHEN 'submit' THEN 'sent' ELSE 'effective' END AS state, e.actor_id, e.created_at,
          v.version_no
        FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a ON a.case_id = link.case_id
        JOIN hr.roster_version AS v ON v.version_id = a.version_id
        JOIN hr.roster_approval_event AS e ON e.case_id = a.case_id
        WHERE m.status = 'submitted' AND link.submission_id = m.submission_id AND e.action IN ('submit', 'effective')
          AND v.status IN ('submitted', 'effective', 'superseded') AND a.submitted_by <> m.employee_id
        ORDER BY e.event_id DESC LIMIT 1) AS last
      WHERE hr.roster_member_snapshot((
        SELECT q.version_id FROM hr.roster_version AS q WHERE q.department_id = m.department_id AND q.month_start = m.month_start
          AND q.version_no < last.version_no AND q.status <> 'draft' AND (last.state = 'sent' OR q.effective_at IS NOT NULL)
        ORDER BY q.version_no DESC LIMIT 1), m.employee_id) IS DISTINCT FROM m.snapshot
    ) AS x
    WHERE (p_employee IS NULL OR m.employee_id = p_employee) AND m.status IN ('submitted', 'returned')
      AND NOT EXISTS (SELECT 1 FROM hr.roster_member_submission AS n WHERE n.department_id = m.department_id
        AND n.month_start = m.month_start AND n.employee_id = m.employee_id AND n.submission_id > m.submission_id)
  ), member_updates AS (
    SELECT format('progress:submission:%s:%s', m.submission_id, m.event_id), m.employee_id, 'roster', 'roster_member',
      NULL::bigint, m.department_id, m.submitted_at, m.created_at, m.state, NULL::bigint, NULL::text, m.reason,
      format('/roster?month=%s&unit=%s&person=%s', to_char(m.month_start, 'YYYY-MM'), m.department_id, m.employee_id),
      jsonb_build_object('month', to_char(m.month_start, 'YYYY-MM'), 'unitId', m.department_id)
    FROM members AS m WHERE m.actor_id <> m.employee_id AND m.created_at > (SELECT s.at FROM since AS s)
  ), updates AS (
    SELECT * FROM case_updates UNION ALL SELECT * FROM unit_updates UNION ALL SELECT * FROM member_updates
  )
  SELECT u.event_key, u.recipient_id, u.page, u.case_id, u.created_at, p.name::text, d.name::text, u.submitted_at,
    jsonb_build_object('kind', 'update', 'key', u.event_key, 'of', u.kind, 'page', u.page, 'caseId', u.case_id::text,
      'path', u.path, 'state', u.state, 'at', u.created_at, 'step', u.step, 'next', u.next, 'reason', u.reason,
      'details', u.details)
  FROM updates AS u
  JOIN hr.employee AS p ON p.employee_id = u.recipient_id
  JOIN hr.department AS d ON d.department_id = u.department_id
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
      hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan,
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
    'roster_unit_plan', (SELECT count(*) FROM hr.roster_unit_plan),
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
    hr.roster_approval_event, hr.roster_approval_dependency, hr.roster_unit_plan,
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

DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.roster_unit_plan', 'TABLE hr.roster_unit_order',
    'FUNCTION hr.roster_unit_sheet_days(integer, date)', 'FUNCTION hr.roster_unit_sheet_check(bigint)',
    'FUNCTION hr.roster_unit_sheet(integer, integer, date)',
    'FUNCTION hr.roster_unit_sheet_save(integer, integer, date, integer, jsonb, jsonb)',
    'FUNCTION hr.roster_unit_order_save(integer, integer, integer[])',
    'FUNCTION hr.roster_unit_sheet_send(integer, integer, date, jsonb, text, text, boolean, text)'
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
