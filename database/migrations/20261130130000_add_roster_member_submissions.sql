SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE TABLE hr.roster_member_submission (
  submission_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  department_id integer NOT NULL REFERENCES hr.department ON DELETE RESTRICT,
  month_start date NOT NULL CHECK (extract(day FROM month_start) = 1),
  employee_id integer NOT NULL REFERENCES hr.employee ON DELETE RESTRICT,
  version_id bigint NOT NULL REFERENCES hr.roster_version ON DELETE RESTRICT,
  submitted_by integer NOT NULL REFERENCES hr.employee ON DELETE RESTRICT,
  submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  is_late boolean NOT NULL,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','withdrawn','returned')),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'array' AND snapshot <> '[]'::jsonb)
);

CREATE UNIQUE INDEX uq_roster_member_submission_active
  ON hr.roster_member_submission (department_id,month_start,employee_id) WHERE status = 'submitted';
CREATE INDEX ix_roster_member_submission_history
  ON hr.roster_member_submission (department_id,month_start,employee_id,submission_id DESC);

CREATE TABLE hr.roster_member_submission_event (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id bigint NOT NULL REFERENCES hr.roster_member_submission ON DELETE RESTRICT,
  actor_id integer NOT NULL REFERENCES hr.employee ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('submit','withdraw','return')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  reason text CHECK (char_length(reason) <= 500)
);

CREATE INDEX ix_roster_member_submission_event_history
  ON hr.roster_member_submission_event (submission_id,event_id DESC);

ALTER TABLE hr.roster_member_submission ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr.roster_member_submission_event ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION hr.roster_month_workflow_lock(p_month date)
RETURNS void LANGUAGE sql STRICT SET search_path = pg_catalog AS $$
  SELECT pg_advisory_xact_lock(8293,p_month-DATE '2000-01-01')
$$;

CREATE FUNCTION hr.roster_member_can_write(p_actor integer,p_unit integer,p_employee integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.employee AS target JOIN hr.department AS d USING (department_id)
    WHERE target.employee_id=p_employee AND target.department_id=p_unit
      AND target.employment_status='active' AND d.is_active
      AND (target.employee_id=p_actor OR p_actor=(
        SELECT min(m.employee_id) FROM hr.department_manager AS m
        JOIN hr.employee AS manager USING (employee_id)
        CROSS JOIN (SELECT (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date AS today) AS calendar
        WHERE m.department_id=p_unit AND m.role IN ('head','acting') AND manager.employment_status='active'
          AND (m.start_date IS NULL OR m.start_date<=calendar.today)
          AND (m.end_date IS NULL OR m.end_date>=calendar.today)
        HAVING count(*)=1
      ))
  )
$$;

-- The aggregation migration replaces this hook with a lookup of live case memberships.
CREATE FUNCTION hr.roster_member_is_aggregated(p_submission bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT false
$$;

CREATE FUNCTION hr.roster_member_snapshot(p_version bigint,p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'employeeId',d.employee_id,'date',to_char(d.work_date,'YYYY-MM-DD'),'kind',d.day_kind,
    'code',coalesce(d.shift_code,CASE d.day_kind WHEN 'work' THEN 'X' ELSE 'OFF' END),'note',d.note,
    'segments',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'start',to_char(s.starts_at AT TIME ZONE 'Asia/Taipei','HH24:MI'),
        'end',to_char(s.ends_at AT TIME ZONE 'Asia/Taipei','HH24:MI'),
        'startNextDay',(s.starts_at AT TIME ZONE 'Asia/Taipei')::date>d.work_date,
        'endNextDay',(s.ends_at AT TIME ZONE 'Asia/Taipei')::date>d.work_date
      ) ORDER BY s.segment_no) FROM hr.roster_shift_segment AS s WHERE s.roster_day_id=d.roster_day_id
    ),'[]'::jsonb)
  ) ORDER BY d.work_date),'[]'::jsonb)
  FROM hr.roster_day AS d WHERE d.version_id=p_version AND d.employee_id=p_employee
$$;

CREATE OR REPLACE FUNCTION hr.roster_draft_save(
  p_viewer_id integer,p_unit_id integer,p_employee_id integer,p_month date,
  p_revision integer,p_dates date[],p_kind text,p_starts integer[],p_ends integer[],p_code text,p_note text,p_legacy boolean
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
    SELECT 1 FROM hr.roster_version WHERE department_id=p_unit_id AND month_start=p_month AND status IN ('submitted','effective')
  ) AND NOT EXISTS (
    SELECT 1 FROM hr.roster_version WHERE department_id=p_unit_id AND month_start=p_month AND status='draft'
  ) THEN RETURN hr.roster_approval_error(409,'班表已送出或生效，請重新載入。'); END IF;

  RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
END;
$$;

CREATE FUNCTION hr.roster_member_submit(
  p_actor integer,p_unit integer,p_employee integer,p_month date,p_revision integer,p_due_day integer
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  draft hr.roster_version%ROWTYPE;
  submission bigint;
  days jsonb;
  conflict date;
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 OR p_revision IS NULL OR p_revision<0
    OR p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN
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

  SELECT d.work_date INTO conflict
  FROM hr.roster_day AS d JOIN hr.roster_shift_segment AS s USING (roster_day_id)
  JOIN hr.roster_day AS other ON other.employee_id=d.employee_id AND other.work_date BETWEEN d.work_date-1 AND d.work_date+1
  JOIN hr.roster_version AS other_version ON other_version.version_id=other.version_id
  JOIN hr.roster_shift_segment AS other_segment ON other_segment.roster_day_id=other.roster_day_id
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

  INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,is_late,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),days)
  RETURNING submission_id INTO submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
  RETURN jsonb_build_object('submissionId',submission::text);
END;
$$;

CREATE FUNCTION hr.roster_member_withdraw(p_actor integer,p_submission bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  item hr.roster_member_submission%ROWTYPE;
BEGIN
  SELECT s.* INTO item FROM hr.roster_member_submission AS s WHERE s.submission_id=p_submission;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆個人班表。'); END IF;

  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(item.month_start);
  SELECT s.* INTO STRICT item FROM hr.roster_member_submission AS s WHERE s.submission_id=p_submission FOR UPDATE;
  IF NOT hr.roster_member_can_write(p_actor,item.department_id,item.employee_id) THEN
    RETURN hr.roster_approval_error(403,'只能取回自己或直屬單位成員送出的班表。');
  END IF;
  IF item.status='withdrawn' THEN RETURN jsonb_build_object('submissionId',item.submission_id::text); END IF;
  IF item.status<>'submitted' OR hr.roster_member_is_aggregated(item.submission_id) OR NOT EXISTS (
    SELECT 1 FROM hr.roster_version AS v
    WHERE v.department_id=item.department_id AND v.month_start=item.month_start AND v.status='draft'
  ) THEN RETURN hr.roster_approval_error(409,'這筆班表已彙整或退回，請重新載入。'); END IF;

  UPDATE hr.roster_member_submission SET status='withdrawn' WHERE submission_id=item.submission_id;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (item.submission_id,p_actor,'withdraw');
  RETURN jsonb_build_object('submissionId',item.submission_id::text);
END;
$$;

CREATE FUNCTION hr.roster_member_states(p_actor integer,p_unit integer,p_month date,p_due_day integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH visibility AS (
    SELECT hr.has_system_admin_grant(p_actor) OR EXISTS (
      SELECT 1 FROM hr.roster_approval_path(p_unit) AS p
      JOIN hr.roster_approval_managers() AS m USING (department_id) WHERE m.employee_id=p_actor
    ) AS view_all
    WHERE hr.roster_approval_scope(p_actor,p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
      AND p_due_day BETWEEN 1 AND 31
  ), current_version AS (
    SELECT v.status FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status IN ('draft','submitted','effective')
    ORDER BY (v.status IN ('draft','submitted')) DESC LIMIT 1
  ), members AS (
    SELECT e.employee_id,s.submission_id,s.status AS submission_status,v.status AS version_status,
      hr.roster_member_can_write(p_actor,p_unit,e.employee_id) AS can_write
    FROM visibility CROSS JOIN hr.employee AS e LEFT JOIN current_version AS v ON true
    LEFT JOIN LATERAL (
      SELECT m.submission_id,m.status FROM hr.roster_member_submission AS m
      WHERE m.department_id=p_unit AND m.month_start=p_month AND m.employee_id=e.employee_id
      ORDER BY (m.status='submitted') DESC,m.submission_id DESC LIMIT 1
    ) AS s ON true
    WHERE e.department_id=p_unit AND e.employment_status='active' AND (visibility.view_all OR e.employee_id=p_actor)
  ), actions AS (
    SELECT m.*,
      m.can_write AND coalesce(m.version_status,'draft')='draft' AND m.submission_status IS DISTINCT FROM 'submitted' AS can_edit,
      CASE WHEN m.version_status IN ('submitted','effective') THEN m.version_status
        WHEN m.submission_status IN ('submitted','returned') THEN m.submission_status ELSE 'draft' END AS member_status
    FROM members AS m
  )
  SELECT coalesce(jsonb_object_agg(a.employee_id::text,jsonb_strip_nulls(jsonb_build_object(
    'status',a.member_status,'canEdit',a.can_edit,'canSubmit',a.can_edit,
    'canWithdraw',a.can_write AND coalesce(a.version_status='draft',false)
      AND coalesce(a.submission_status='submitted',false) AND NOT hr.roster_member_is_aggregated(a.submission_id),
    'submissionId',CASE WHEN a.submission_status IN ('submitted','returned') THEN a.submission_id::text END,
    'reason',CASE WHEN a.submission_status='returned' THEN (
      SELECT e.reason FROM hr.roster_member_submission_event AS e
      WHERE e.submission_id=a.submission_id AND e.action='return' ORDER BY e.event_id DESC LIMIT 1
    ) END
  ))),'{}'::jsonb) FROM actions AS a
$$;

DO $permissions$
DECLARE
  principal name;
  principals text := 'PUBLIC';
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'hr_collector','anon','authenticated','service_role','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot'
  ) LOOP
    principals:=principals || ', ' || quote_ident(principal);
  END LOOP;
  EXECUTE 'REVOKE ALL ON hr.roster_member_submission, hr.roster_member_submission_event FROM ' || principals;
  EXECUTE 'REVOKE ALL ON SEQUENCE hr.roster_member_submission_submission_id_seq, '
    'hr.roster_member_submission_event_event_id_seq FROM ' || principals;
  EXECUTE 'REVOKE ALL ON FUNCTION hr.roster_month_workflow_lock(date), hr.roster_member_can_write(integer,integer,integer), '
    'hr.roster_member_is_aggregated(bigint), hr.roster_member_snapshot(bigint,integer), '
    'hr.roster_member_submit(integer,integer,integer,date,integer,integer), '
    'hr.roster_member_withdraw(integer,bigint), hr.roster_member_states(integer,integer,date,integer) FROM ' || principals;
END;
$permissions$;

RESET ROLE;
