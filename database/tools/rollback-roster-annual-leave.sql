-- Compensating script for 20261223090000_plan_annual_leave_in_rosters.
-- Run as the database owner in one transaction (psql -1), after the web version without 特休假 is deployed. It stops when
-- any roster has a 特休假 day, listing how many: decide what those days become first. Otherwise it puts back the seven
-- functions, the name of R and the choice of L, and removes AL and the journal row.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $planned$
DECLARE
  planned text;
BEGIN
  SELECT string_agg(format('%s %s', x.status, x.days), ', ' ORDER BY x.status) INTO planned FROM (
    SELECT v.status, count(*) AS days FROM hr.roster_day AS d JOIN hr.roster_version AS v USING (version_id)
    JOIN hr.roster_shift_type AS t USING (shift_type_id)
    WHERE t.department_id IS NULL AND t.kind = 'off' AND t.code = 'AL' GROUP BY v.status
  ) AS x;
  IF planned IS NOT NULL THEN RAISE EXCEPTION 'Rosters still have 特休假 days: %', planned; END IF;
END;
$planned$;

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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_draft_save(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 THEN
    RETURN hr.roster_approval_error(422,'請檢查日期、班別、備註及時段起訖。');
  END IF;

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

  RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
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

  INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,days)
  RETURNING submission_id INTO submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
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
    -- Approved 長假 around the month, for the days that take no shift.
    'longLeaves',nullif(hr.long_leaves(ARRAY[a.employee_id],p_month-7,(p_month+interval '1 month')::date+6,true),'[]'::jsonb)
  ))),'{}'::jsonb) FROM actions AS a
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
      'jobTitle', p.job_title) ORDER BY p.employee_no) FROM people AS p), '[]'::jsonb),
    'days', coalesce((SELECT jsonb_agg(day - 'note' ORDER BY day->>'date', (day->>'employeeId')::integer)
      FROM hr.roster_workspace_draft(p_unit, p_month,
        (SELECT jsonb_agg(jsonb_build_object('employeeId', p.employee_id)) FROM people AS p)) AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.days) AS day), '[]'::jsonb),
    -- Colleagues see that someone is on 長假, not the 假別.
    'longLeaves', hr.long_leaves(ARRAY(SELECT p.employee_id FROM people AS p), p_month-7,
      (p_month+interval '1 month')::date+6, false))
  FROM member
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_day_label(p_day jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT CASE WHEN jsonb_typeof(p_day) = 'object' THEN jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code',
    'name', p_day->'name', 'start', p_day->'segments'->0->'start', 'end', p_day->'segments'->-1->'end') END
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_swap_changes(p_days jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', theirs.day) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$function$
;

DELETE FROM hr.roster_shift_type WHERE department_id IS NULL AND kind = 'off' AND code = 'AL';
UPDATE hr.roster_shift_type SET name = '例假' WHERE department_id IS NULL AND kind = 'off' AND code = 'R';
UPDATE hr.roster_shift_type SET is_active = true WHERE department_id IS NULL AND kind = 'off' AND code = 'L';

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261223090000_plan_annual_leave_in_rosters';
