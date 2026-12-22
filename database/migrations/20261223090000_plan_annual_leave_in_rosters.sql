SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 特休 planned in 班表編輯 comes off the balance when the roster is in force, 8 hours a day, with no 請假 to send.
-- * New day off AL 特休假. R is called 一般休假 beside it, and L 請假 can no longer be chosen; days planned as L stay.
-- * Seven functions change, with their signatures and grants as they were. No table, column, index or trigger changes, and
--   no roster, leave or balance row is written.

INSERT INTO hr.roster_shift_type(code, name, kind, sort_order) VALUES ('AL', '特休假', 'off', 85);
UPDATE hr.roster_shift_type SET name = '一般休假' WHERE department_id IS NULL AND kind = 'off' AND code = 'R';
UPDATE hr.roster_shift_type SET is_active = false WHERE department_id IS NULL AND kind = 'off' AND code = 'L';

-- 特休假 in rosters counts as 請假 does: used once in force, set aside before that. All read from the rosters, so a 調班,
-- a 代班, a cleared day or a cancelled leave changes the balance by itself.
CREATE OR REPLACE FUNCTION hr.annual_leave_balance(p_employee integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH base AS (
    SELECT e.employee_id, e.hire_date, o.minutes AS opening, o.set_at,
      (now() AT TIME ZONE 'Asia/Taipei')::date AS today, e.department_id, k.shift_type_id
    FROM hr.employee AS e
    LEFT JOIN hr.roster_shift_type AS k ON k.department_id IS NULL AND k.kind = 'off' AND k.code = 'AL'
    LEFT JOIN hr.annual_leave_opening AS o ON o.employee_id = e.employee_id
    WHERE e.employee_id = p_employee
  ), planned AS (
    -- Every day of the person's rosters planned as 特休假, whatever became of the version it is in.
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
    -- The same when the opening balance was set, which had them taken off already.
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
  ), totals AS (
    SELECT b.*,
      (SELECT coalesce(sum(g.minutes), 0)
        FROM hr.annual_leave_grants(b.employee_id, (b.set_at AT TIME ZONE 'Asia/Taipei')::date, b.today) AS g)
        AS granted,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'approved'
          AND a.closed_at > b.set_at) + (SELECT count(*) * 480 FROM charged) AS used,
      (SELECT coalesce(sum(x.minutes), 0)
        FROM hr.leave_cancellation AS x JOIN hr.approval_case AS c ON c.case_id = x.case_id
        JOIN hr.leave_request AS l ON l.case_id = x.leave_case_id JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.closed_at <= b.set_at
          AND c.status = 'approved' AND c.closed_at > b.set_at) + (SELECT count(*) * 480 FROM charged_before) AS returned,
      (SELECT coalesce(sum(l.minutes), 0)
        FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
        WHERE l.employee_id = b.employee_id AND l.leave_type = 'annual' AND a.status = 'submitted') AS pending,
      (SELECT count(*) * 480 FROM kept) AS planned,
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

-- Planning 特休假 needs an opening balance and enough left for every day chosen.
CREATE OR REPLACE FUNCTION hr.roster_draft_save(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  -- 特休假 takes 8 hours a day off the person's balance.
  annual constant boolean := p_kind IS NOT DISTINCT FROM 'off' AND p_code IS NOT DISTINCT FROM 'AL';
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

  -- 請假 and 調班 take a person's lock before the roster's; planning 特休假 does too, so no hour is used twice.
  IF annual THEN PERFORM pg_advisory_xact_lock(7101,p_employee_id); END IF;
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

  IF NOT annual THEN
    RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
  END IF;

  balance:=hr.annual_leave_balance(p_employee_id);
  IF NOT coalesce((balance->>'set')::boolean,false) THEN
    RETURN hr.roster_approval_error(422,'尚未設定特休起始餘額，請洽人事。');
  END IF;
  -- The balance leaves out drafts of past months, so their 特休假 days are counted here.
  before_minutes:=(balance->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
    SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
      AND d.day_kind='off' AND d.shift_code='AL') ELSE 0 END;
  BEGIN
    result:=hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
    IF result?'error' THEN RETURN result; END IF;
    after_minutes:=(hr.annual_leave_balance(p_employee_id)->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
      SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
      WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
        AND d.day_kind='off' AND d.shift_code='AL') ELSE 0 END;
    -- Saving days already planned again, with another note, stays possible when the balance has fallen below zero.
    IF after_minutes<0 AND after_minutes<before_minutes THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
  EXCEPTION WHEN SQLSTATE 'P7105' THEN
    after_minutes:=greatest(cardinality(p_dates)+floor(after_minutes/480.0)::integer,0);
    RETURN hr.roster_approval_error(422,CASE WHEN after_minutes=0 THEN '特休餘額不足 8 小時，不能排特休假。'
      ELSE '特休餘額不足，這次最多可排 ' || after_minutes || ' 天。' END);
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
    -- 特休假 is checked for the last time here, with this month counted; sending the unit and approving do not check it,
    -- so one person's balance cannot hold up the unit.
    IF EXISTS (
      SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=draft.version_id AND d.employee_id=p_employee
        AND d.day_kind='off' AND d.shift_code='AL'
    ) THEN
      available:=(hr.annual_leave_balance(p_employee)->>'availableMinutes')::integer;
      IF available IS NULL OR available<0 THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
    END IF;
  EXCEPTION WHEN SQLSTATE 'P7105' THEN
    RETURN hr.roster_approval_error(422,CASE WHEN available IS NULL THEN '尚未設定特休起始餘額，請洽人事。'
      ELSE '特休餘額不足 ' || trim_scale(round(-available/60.0,1)) || ' 小時，請減少特休假後再送出。' END);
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
    -- What the person can still plan as 特休假, for whoever plans their days.
    'annualLeave',CASE WHEN a.can_write THEN (
      SELECT jsonb_build_object('set',b.body->'set','availableMinutes',b.body->'availableMinutes')
      FROM (SELECT hr.annual_leave_balance(a.employee_id) AS body) AS b) END,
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

CREATE OR REPLACE FUNCTION hr.roster_day_label(p_day jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 調班 and 代班 are read by colleagues, who see a day off as 休假 whatever it is.
  SELECT CASE WHEN jsonb_typeof(p_day) = 'object' AND p_day->>'kind' = 'off' THEN
      '{"kind":"off","code":null,"name":"休假","start":null,"end":null}'::jsonb
    WHEN jsonb_typeof(p_day) = 'object' THEN jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code',
    'name', p_day->'name', 'start', p_day->'segments'->0->'start', 'end', p_day->'segments'->-1->'end') END
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_swap_changes(p_days jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 特休假 is the person's own and does not go to the colleague, whose day becomes 一般休假.
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId', mine.day->'employeeId', 'date', mine.day->'date',
      'before', mine.day, 'after', CASE WHEN theirs.day->>'kind' = 'off' AND theirs.day->>'code' = 'AL'
        THEN theirs.day || (SELECT jsonb_build_object('code', t.code, 'name', t.name, 'shiftTypeId', t.shift_type_id)
          FROM hr.roster_shift_type AS t WHERE t.department_id IS NULL AND t.kind = 'off' AND t.code = 'R')
        ELSE theirs.day END) ORDER BY mine.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(p_days) WITH ORDINALITY AS mine(day, ordinality)
  JOIN jsonb_array_elements(p_days) AS theirs(day)
    ON theirs.day->>'date' = mine.day->>'date' AND theirs.day->>'employeeId' <> mine.day->>'employeeId'
$function$
;

RESET ROLE;
