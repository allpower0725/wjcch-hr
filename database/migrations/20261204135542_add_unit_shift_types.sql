SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

-- Shift types gain a surrogate key so each scheduling unit can own its codes.
ALTER TABLE hr.roster_shift_type
  ADD COLUMN shift_type_id bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN department_id integer,
  ADD COLUMN is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN note text,
  ADD COLUMN revision integer NOT NULL DEFAULT 0,
  ADD COLUMN updated_at timestamptz,
  ADD COLUMN updated_by_employee_id integer;

ALTER TABLE hr.roster_shift_type_version
  ADD COLUMN shift_type_id bigint,
  ADD COLUMN published_by_employee_id integer,
  ADD CONSTRAINT roster_shift_type_version_published_by_fkey FOREIGN KEY (published_by_employee_id)
    REFERENCES hr.employee(employee_id) ON DELETE RESTRICT;
ALTER TABLE hr.roster_day ADD COLUMN shift_type_id bigint;

-- Published versions are immutable; the backfill only links them to their shift type.
ALTER TABLE hr.roster_shift_type_version DISABLE TRIGGER roster_protect_shift_type_version;
UPDATE hr.roster_shift_type_version AS v SET shift_type_id=t.shift_type_id
FROM hr.roster_shift_type AS t WHERE t.code=v.shift_code;
ALTER TABLE hr.roster_shift_type_version ENABLE TRIGGER roster_protect_shift_type_version;

UPDATE hr.roster_day AS d SET shift_type_id=t.shift_type_id
FROM hr.roster_shift_type AS t WHERE t.code=d.shift_code;

ALTER TABLE hr.roster_day
  DROP CONSTRAINT roster_day_shift_kind_fkey,
  DROP CONSTRAINT roster_day_shift_version_fkey;
ALTER TABLE hr.roster_shift_type DROP CONSTRAINT roster_shift_type_active_version_fkey;
ALTER TABLE hr.roster_shift_type_segment DROP CONSTRAINT roster_shift_type_segment_version_fkey;
ALTER TABLE hr.roster_shift_type_version DROP CONSTRAINT roster_shift_type_version_shift_code_fkey;

ALTER TABLE hr.roster_shift_type
  DROP CONSTRAINT roster_shift_type_code_kind_key,
  DROP CONSTRAINT roster_shift_type_pkey,
  ADD CONSTRAINT roster_shift_type_pkey PRIMARY KEY (shift_type_id),
  ADD CONSTRAINT roster_shift_type_scope_code_key UNIQUE NULLS NOT DISTINCT (department_id, code),
  ADD CONSTRAINT roster_shift_type_id_code_kind_key UNIQUE (shift_type_id, code, kind),
  ADD CONSTRAINT roster_shift_type_department_fkey FOREIGN KEY (department_id)
    REFERENCES hr.department(department_id) ON DELETE RESTRICT,
  ADD CONSTRAINT roster_shift_type_updated_by_fkey FOREIGN KEY (updated_by_employee_id)
    REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  ADD CONSTRAINT roster_shift_type_code_check CHECK (code ~ '^[A-Z][A-Z0-9:-]{0,11}$'),
  ADD CONSTRAINT roster_shift_type_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 20),
  ADD CONSTRAINT roster_shift_type_note_check CHECK (char_length(note) <= 100),
  ADD CONSTRAINT roster_shift_type_unit_scope_check CHECK (department_id IS NULL OR (kind = 'work' AND NOT legacy));

ALTER TABLE hr.roster_shift_type_version
  ALTER COLUMN shift_type_id SET NOT NULL,
  DROP CONSTRAINT roster_shift_type_version_shift_code_shift_type_version_id_key,
  DROP COLUMN shift_code,
  ADD CONSTRAINT roster_shift_type_version_shift_type_fkey FOREIGN KEY (shift_type_id)
    REFERENCES hr.roster_shift_type(shift_type_id),
  ADD CONSTRAINT roster_shift_type_version_shift_type_id_key UNIQUE (shift_type_id, shift_type_version_id);

ALTER TABLE hr.roster_shift_type_segment
  DROP COLUMN shift_code,
  ADD CONSTRAINT roster_shift_type_segment_version_fkey FOREIGN KEY (shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_type_version_id);

ALTER TABLE hr.roster_shift_type
  ADD CONSTRAINT roster_shift_type_active_version_fkey FOREIGN KEY (shift_type_id, active_version_id)
    REFERENCES hr.roster_shift_type_version(shift_type_id, shift_type_version_id);

ALTER TABLE hr.roster_day
  ADD CONSTRAINT roster_day_shift_type_fkey FOREIGN KEY (shift_type_id, shift_code, day_kind)
    REFERENCES hr.roster_shift_type(shift_type_id, code, kind),
  ADD CONSTRAINT roster_day_shift_version_fkey FOREIGN KEY (shift_type_id, shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_type_id, shift_type_version_id),
  ADD CONSTRAINT roster_day_shift_type_check CHECK ((shift_code IS NULL) = (shift_type_id IS NULL));
CREATE INDEX ix_roster_day_shift_type ON hr.roster_day(shift_type_id) WHERE shift_type_id IS NOT NULL;

CREATE OR REPLACE FUNCTION hr.roster_protect_shift_type_version()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Published roster shift versions are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;

  IF NEW.published_at IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM hr.roster_shift_type WHERE shift_type_id=NEW.shift_type_id AND kind='work')
    OR NOT EXISTS (SELECT 1 FROM hr.roster_shift_type_segment WHERE shift_type_version_id=NEW.shift_type_version_id)
    OR EXISTS (
      SELECT 1 FROM (
        SELECT start_minute, lag(end_minute) OVER (ORDER BY segment_no) AS previous_end
        FROM hr.roster_shift_type_segment WHERE shift_type_version_id=NEW.shift_type_version_id
      ) AS ordered WHERE start_minute < previous_end
    )
  ) THEN
    RAISE EXCEPTION 'Published shift versions require ordered, non-overlapping work segments' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP FUNCTION hr.roster_publish_shift_type_version(text,integer[],integer[]);
CREATE FUNCTION hr.roster_publish_shift_type_version(
  p_shift_type_id bigint, p_starts integer[], p_ends integer[], p_actor integer
)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  new_version_id bigint;
BEGIN
  IF cardinality(p_starts) IS NULL OR cardinality(p_ends) IS NULL
    OR cardinality(p_starts) NOT BETWEEN 1 AND 1440 OR cardinality(p_starts)<>cardinality(p_ends) THEN
    RAISE EXCEPTION 'A shift preset requires matching start and end times' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(8292,1);
  PERFORM 1 FROM hr.roster_shift_type WHERE shift_type_id=p_shift_type_id AND kind='work' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'A shift preset requires a work shift type' USING ERRCODE = '22023'; END IF;

  INSERT INTO hr.roster_shift_type_version(shift_type_id,published_by_employee_id) VALUES(p_shift_type_id,p_actor)
    RETURNING shift_type_version_id INTO new_version_id;
  INSERT INTO hr.roster_shift_type_segment(shift_type_version_id,segment_no,start_minute,end_minute)
  SELECT new_version_id,row_number() OVER (ORDER BY first_minute),first_minute,last_minute
  FROM unnest(p_starts,p_ends) AS part(first_minute,last_minute);

  UPDATE hr.roster_shift_type_version SET published_at=statement_timestamp() WHERE shift_type_version_id=new_version_id;
  UPDATE hr.roster_shift_type SET active_version_id=new_version_id WHERE shift_type_id=p_shift_type_id;
  RETURN new_version_id;
END;
$$;

-- A unit uses its own list once it has any active work shift; otherwise the default list applies.
CREATE FUNCTION hr.roster_unit_uses_own_shifts(p_unit integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_shift_type
    WHERE department_id=p_unit AND is_active AND kind='work'
  )
$$;

CREATE FUNCTION hr.roster_unit_shift_types(p_unit integer)
RETURNS SETOF hr.roster_shift_type LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT t.* FROM hr.roster_shift_type AS t
  WHERE t.is_active AND NOT t.legacy AND (
    (t.kind='off' AND t.department_id IS NULL)
    OR (t.kind='work' AND t.department_id IS NOT DISTINCT FROM
      (SELECT p_unit WHERE hr.roster_unit_uses_own_shifts(p_unit)))
  )
$$;

-- Legacy codes keep resolving hospital-wide so entries saved before shift types stay editable.
CREATE FUNCTION hr.roster_resolve_shift(p_unit integer, p_code text, p_kind text)
RETURNS bigint LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT shift_type_id FROM (
    SELECT t.shift_type_id, 0 AS priority FROM hr.roster_unit_shift_types(p_unit) AS t
    WHERE t.code=p_code AND t.kind=p_kind
    UNION ALL
    SELECT t.shift_type_id, 1 FROM hr.roster_shift_type AS t
    WHERE t.legacy AND t.department_id IS NULL AND t.code=p_code AND t.kind=p_kind
  ) AS found ORDER BY priority LIMIT 1
$$;

CREATE FUNCTION hr.roster_shift_options(p_unit integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH listed AS (
    SELECT t.*, s.shift_type_id IS NOT NULL AS selectable
    FROM hr.roster_shift_type AS t
    LEFT JOIN hr.roster_unit_shift_types(p_unit) AS s USING (shift_type_id)
    WHERE s.shift_type_id IS NOT NULL OR t.legacy OR EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v USING (version_id)
      WHERE d.shift_type_id=t.shift_type_id AND v.department_id=p_unit
    )
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', t.shift_type_id, 'code', t.code, 'name', t.name, 'kind', t.kind, 'legacy', t.legacy,
    'departmentId', t.department_id, 'selectable', t.selectable, 'note', t.note,
    'defaults', coalesce((
      SELECT jsonb_agg(jsonb_build_object('start', s.start_minute, 'end', s.end_minute) ORDER BY s.segment_no)
      FROM hr.roster_shift_type_segment AS s WHERE s.shift_type_version_id = t.active_version_id
    ), '[]'::jsonb)
  ) ORDER BY NOT t.selectable, t.legacy, t.sort_order, t.code), '[]'::jsonb)
  FROM listed AS t
$$;

-- Kept for pages deployed before unit shift types; returns the default list.
CREATE OR REPLACE FUNCTION hr.roster_shift_options()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT hr.roster_shift_options(NULL::integer)
$$;

CREATE OR REPLACE FUNCTION hr.roster_draft_save_impl(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  draft_id bigint;
  draft_revision integer;
  conflict_date date;
  requested_minutes int4range[];
  active_preset_id bigint;
  previous_presets jsonb;
  shift_id bigint;
  invalid constant jsonb := jsonb_build_object('status', 422, 'error', '請檢查日期、班別、備註及時段起訖。');
  stale constant jsonb := jsonb_build_object('status', 409, 'error', '這個月的草稿已更新。請重新載入班表，再核對要儲存的日期。');
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month) <> 1 OR p_revision IS NULL OR p_revision < 0
    OR p_dates IS NULL OR cardinality(p_dates) NOT BETWEEN 1 AND 31
    OR cardinality(p_dates) <> (SELECT count(DISTINCT day) FROM unnest(p_dates) AS day)
    OR EXISTS (SELECT 1 FROM unnest(p_dates) AS day WHERE day < p_month OR day >= p_month + interval '1 month')
    OR p_starts IS NULL OR p_ends IS NULL OR cardinality(p_starts) <> cardinality(p_ends)
    OR (p_kind IS NOT NULL AND p_kind NOT IN ('work', 'off'))
    OR (p_kind IS DISTINCT FROM 'work' AND cardinality(p_starts) <> 0)
    OR (p_kind IS NULL AND (p_code IS NOT NULL OR p_note IS NOT NULL))
    OR (p_kind IS NOT NULL AND NOT p_legacy AND p_code IS NULL)
    OR char_length(p_note) > 100
  THEN
    RETURN invalid;
  END IF;

  IF p_kind = 'work' AND (
    cardinality(p_starts) NOT BETWEEN 1 AND 1440
    OR EXISTS (
      SELECT 1
      FROM unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      WHERE first_minute IS NULL OR last_minute IS NULL
        OR first_minute < 0 OR last_minute > 2879 OR first_minute >= last_minute
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT first_minute, lag(last_minute) OVER (ORDER BY first_minute) AS previous_end
        FROM unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      ) AS ordered WHERE first_minute < previous_end
    )
  ) THEN
    RETURN invalid;
  END IF;

  IF p_code IS NOT NULL THEN shift_id := hr.roster_resolve_shift(p_unit_id, p_code, p_kind); END IF;

  -- Serialize saves across unit and month boundaries for the same employee.
  PERFORM pg_advisory_xact_lock(8291, p_employee_id);
  SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
  WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
  FOR UPDATE;
  IF coalesce(draft_revision, 0) <> p_revision OR draft_revision = 2147483647 THEN RETURN stale; END IF;

  -- A code outside the unit's list is accepted only when every date already uses that same shift.
  IF p_code IS NOT NULL AND shift_id IS NULL THEN
    SELECT CASE WHEN count(*) = cardinality(p_dates) AND count(DISTINCT d.shift_type_id) = 1
      THEN min(d.shift_type_id) END INTO shift_id
    FROM hr.roster_day AS d WHERE d.version_id = draft_id AND d.employee_id = p_employee_id
      AND d.work_date = ANY(p_dates) AND d.shift_code = p_code AND d.day_kind = p_kind;
    IF shift_id IS NULL THEN RETURN invalid; END IF;
  END IF;

  IF p_legacy AND EXISTS (
    SELECT 1 FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id
      AND work_date = ANY(p_dates) AND (shift_code IS NOT NULL OR note IS NOT NULL)
  ) THEN
    RETURN jsonb_build_object('status', 409, 'error', '請重新載入新版班表，再修改已登記的班次。');
  END IF;

  IF p_kind = 'work' THEN
    WITH proposed AS MATERIALIZED (
      SELECT day, paid.period
      FROM unnest(p_dates) AS day
      CROSS JOIN unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      CROSS JOIN LATERAL unnest(hr.roster_paid_ranges(p_code, day,
        (day::timestamp + first_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei',
        (day::timestamp + last_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei'
      )) AS paid(period)
    ), proposed_conflict AS (
      SELECT following.day
      FROM (
        SELECT day, lower(period) AS starts_at, lag(upper(period)) OVER (ORDER BY period) AS previous_end
        FROM proposed
      ) AS following
      WHERE starts_at < previous_end
    )
    SELECT candidate.day INTO conflict_date
    FROM (
      SELECT day FROM proposed_conflict
      UNION ALL
      SELECT d.work_date
      FROM hr.roster_day AS d
      CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
      JOIN hr.roster_version AS v USING (version_id)
      WHERE d.employee_id = p_employee_id AND v.status = 'draft'
        AND d.work_date BETWEEN (SELECT min(day) - 1 FROM unnest(p_dates) AS day)
          AND (SELECT max(day) + 1 FROM unnest(p_dates) AS day)
        AND NOT (d.version_id IS NOT DISTINCT FROM draft_id AND d.work_date = ANY(p_dates))
        AND EXISTS (SELECT 1 FROM proposed WHERE
          hr.roster_paid_ranges(d.shift_code, d.work_date, s.starts_at, s.ends_at) && proposed.period)
    ) AS candidate ORDER BY candidate.day LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object('status', 409, 'error', '時段與 ' || to_char(conflict_date, 'YYYY-MM-DD') || ' 的班次重疊。');
    END IF;
  END IF;

  IF draft_id IS NULL THEN
    IF p_kind IS NULL THEN RETURN jsonb_build_object('revision', 0); END IF;
    INSERT INTO hr.roster_version (department_id,month_start,version_no,updated_by_employee_id)
    SELECT p_unit_id,p_month,coalesce(max(version_no),0)+1,p_viewer_id
    FROM hr.roster_version WHERE department_id=p_unit_id AND month_start=p_month
    ON CONFLICT DO NOTHING;

    SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
    WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
    FOR UPDATE;
    IF NOT FOUND OR draft_revision <> p_revision THEN RETURN stale; END IF;
  END IF;

  IF p_kind = 'work' THEN
    requested_minutes:=ARRAY(
      SELECT int4range(first_minute,last_minute)
      FROM unnest(p_starts,p_ends) AS part(first_minute,last_minute) ORDER BY first_minute
    );
    SELECT t.active_version_id INTO active_preset_id FROM hr.roster_shift_type AS t
    WHERE t.shift_type_id=shift_id AND t.active_version_id IS NOT NULL AND requested_minutes=ARRAY(
      SELECT int4range(s.start_minute,s.end_minute) FROM hr.roster_shift_type_segment AS s
      WHERE s.shift_type_version_id=t.active_version_id ORDER BY s.segment_no
    );

    -- Preserve an older preset when editing a note or saving its original times again.
    SELECT jsonb_object_agg(d.work_date,d.shift_type_version_id) INTO previous_presets
    FROM hr.roster_day AS d WHERE d.version_id=draft_id AND d.employee_id=p_employee_id
      AND d.work_date=ANY(p_dates) AND d.shift_type_id=shift_id AND d.shift_type_version_id IS NOT NULL
      AND requested_minutes=ARRAY(
        SELECT int4range(s.start_minute,s.end_minute) FROM hr.roster_shift_type_segment AS s
        WHERE s.shift_type_version_id=d.shift_type_version_id ORDER BY s.segment_no
      );
  END IF;

  DELETE FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id AND work_date = ANY(p_dates);
  IF p_kind IS NOT NULL THEN
    WITH added AS (
      INSERT INTO hr.roster_day (version_id, employee_id, work_date, day_kind, shift_code, shift_type_id, note, shift_type_version_id)
      SELECT draft_id, p_employee_id, day, p_kind, p_code, shift_id, nullif(btrim(p_note), ''),
        coalesce((previous_presets->>day::text)::bigint,active_preset_id)
      FROM unnest(p_dates) AS day
      RETURNING roster_day_id, work_date, shift_type_version_id
    )
    INSERT INTO hr.roster_shift_segment (roster_day_id, segment_no, starts_at, ends_at)
    SELECT d.roster_day_id, row_number() OVER (PARTITION BY d.work_date ORDER BY part.first_minute),
      (d.work_date::timestamp + part.first_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei',
      (d.work_date::timestamp + part.last_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei'
    FROM added AS d CROSS JOIN unnest(p_starts, p_ends) AS part(first_minute, last_minute)
    WHERE d.shift_type_version_id IS NULL;
  END IF;
  UPDATE hr.roster_version
  SET revision = draft_revision + 1, updated_by_employee_id = p_viewer_id
  WHERE version_id = draft_id;
  RETURN jsonb_build_object('revision', draft_revision + 1);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.roster_copy_version_days(p_source bigint, p_target bigint, p_omit integer[])
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'pg_catalog'
AS $function$
  WITH copied AS (
    INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id)
    SELECT p_target,employee_id,work_date,day_kind,shift_code,shift_type_id,note,shift_type_version_id FROM hr.roster_day
    WHERE version_id=p_source AND NOT employee_id=ANY(p_omit)
    ON CONFLICT (version_id,employee_id,work_date) DO NOTHING
    RETURNING roster_day_id,employee_id,work_date
  )
  INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
  SELECT c.roster_day_id,s.segment_no,s.starts_at,s.ends_at FROM copied AS c
  JOIN hr.roster_day AS d USING(employee_id,work_date)
  JOIN hr.roster_shift_segment AS s ON s.roster_day_id=d.roster_day_id
  WHERE d.version_id=p_source AND d.shift_type_version_id IS NULL
$function$;

CREATE OR REPLACE FUNCTION hr.roster_member_snapshot(p_version bigint, p_employee integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'employeeId',d.employee_id,'date',to_char(d.work_date,'YYYY-MM-DD'),'kind',d.day_kind,
    'code',coalesce(d.shift_code,CASE d.day_kind WHEN 'work' THEN 'X' ELSE 'OFF' END),'note',d.note,
    'segments',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'start',to_char(s.starts_at AT TIME ZONE 'Asia/Taipei','HH24:MI'),
        'end',to_char(s.ends_at AT TIME ZONE 'Asia/Taipei','HH24:MI'),
        'startNextDay',(s.starts_at AT TIME ZONE 'Asia/Taipei')::date>d.work_date,
        'endNextDay',(s.ends_at AT TIME ZONE 'Asia/Taipei')::date>d.work_date
      ) ORDER BY s.segment_no) FROM hr.roster_day_segments(d) AS s
    ),'[]'::jsonb)
  ) || CASE WHEN d.shift_type_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('shiftId',d.shift_type_id) END
  ORDER BY d.work_date),'[]'::jsonb)
  FROM hr.roster_day AS d WHERE d.version_id=p_version AND d.employee_id=p_employee
$function$;

CREATE OR REPLACE FUNCTION hr.roster_approval_detail_before_packets(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  IF NOT FOUND OR NOT (hr.has_system_admin_grant(p_actor) OR a.submitted_by=p_actor OR EXISTS (
    SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
      AND (s.action='approve' OR s.status='notified')
  )) THEN RETURN hr.roster_approval_error(404,'找不到可查看的班表簽核案件。'); END IF;
  RETURN hr.roster_approval_card(p_actor,p_case) || jsonb_build_object(
    'steps',coalesce((
      SELECT jsonb_agg(jsonb_build_object('position',s.position,'employee',e.name,'action',s.action,'status',s.status,
        'title',j.name,'departmentIds',s.department_ids,
        'roles',(SELECT jsonb_agg(DISTINCT m.role) FROM hr.approval_active_assignments() AS m
          WHERE m.employee_id=s.employee_id AND m.department_id=ANY(s.department_ids)),
        'units',(SELECT jsonb_agg(d.name ORDER BY units.ordinality)
          FROM unnest(s.department_ids) WITH ORDINALITY AS units(id,ordinality)
          JOIN hr.department AS d ON d.department_id=units.id)) ORDER BY s.position)
      FROM hr.roster_approval_step AS s LEFT JOIN hr.employee AS e ON e.employee_id=s.employee_id
      LEFT JOIN hr.job_title AS j USING(job_title_id) WHERE s.case_id=p_case
    ),'[]'),
    'events',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',ev.event_id::text,'actor',e.name,'action',ev.action,
        'at',ev.created_at,'reason',ev.reason) ORDER BY ev.event_id)
      FROM hr.roster_approval_event AS ev JOIN hr.employee AS e ON e.employee_id=ev.actor_id WHERE ev.case_id=p_case
    ),'[]'),
    'days',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',d.roster_day_id::text,'employee',e.name,
        'date',to_char(d.work_date,'YYYY-MM-DD'),'shift',coalesce(t.name,CASE WHEN d.day_kind='work' THEN '自訂工時' ELSE '休息日' END),'note',d.note,
        'times',coalesce((
          SELECT jsonb_agg(jsonb_build_array(
            to_char(s.starts_at AT TIME ZONE 'Asia/Taipei','MM/DD HH24:MI'),
            to_char(s.ends_at AT TIME ZONE 'Asia/Taipei','MM/DD HH24:MI')) ORDER BY s.segment_no)
          FROM hr.roster_day_segments(d) AS s
        ),'[]')) ORDER BY d.work_date,e.employee_no)
      FROM hr.roster_day AS d JOIN hr.employee AS e USING(employee_id)
      LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id=d.shift_type_id WHERE d.version_id=a.version_id
    ),'[]')
  );
END;
$function$;

CREATE OR REPLACE FUNCTION hr.roster_approval_detail(p_actor integer, p_case bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  detail jsonb:=hr.roster_approval_detail_before_packets(p_actor,p_case);
BEGIN
  IF detail?'error' OR NOT EXISTS(
    SELECT 1 FROM hr.roster_approval_case WHERE case_id=p_case AND workflow_mode IN ('aggregate','unit')
  ) THEN RETURN detail; END IF;
  RETURN detail || hr.roster_approval_card(p_actor,p_case) || jsonb_build_object(
    'days',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',m.submission_id::text||'/'||(day->>'date'),'employee',e.name,
        'date',day->>'date','shift',coalesce(t.name,CASE WHEN day->>'kind'='work' THEN '自訂工時' ELSE '休息日' END),
        'note',day->>'note','times',coalesce((
          SELECT jsonb_agg(jsonb_build_array(
            to_char((day->>'date')::date+coalesce((s->>'startNextDay')::boolean,false)::integer,'MM/DD')||' '||(s->>'start'),
            to_char((day->>'date')::date+coalesce((s->>'endNextDay')::boolean,false)::integer,'MM/DD')||' '||(s->>'end')
          ) ORDER BY segments.ordinality)
          FROM jsonb_array_elements(day->'segments') WITH ORDINALITY AS segments(s,ordinality)
        ),'[]')) ORDER BY day->>'date',e.employee_no)
      FROM hr.roster_packet_tree(p_case,true) AS p JOIN hr.roster_approval_case_member AS link USING(case_id)
      JOIN hr.roster_member_submission AS m USING(submission_id) JOIN hr.employee AS e USING(employee_id)
      CROSS JOIN LATERAL jsonb_array_elements(m.snapshot) AS day
      -- Snapshots taken before unit shift types carry only the code, which was hospital-wide then.
      LEFT JOIN hr.roster_shift_type AS t ON CASE WHEN day ? 'shiftId'
        THEN t.shift_type_id=(day->>'shiftId')::bigint
        ELSE t.department_id IS NULL AND t.code=day->>'code' END
    ),'[]')
  );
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
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN stage:=hr.roster_unit_stage(p_actor,p_unit,p_month); END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id INTO selected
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

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,m.submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(m.version_id,e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(r.submission_id)
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'shifts',hr.roster_shift_options(p_unit),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$;

CREATE OR REPLACE FUNCTION hr.admin_switch_draft(p_actor integer, p_unit integer, p_month date, p_hospital_only boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object('revision',d.revision,'days',d.days,'shifts',hr.roster_shift_options(p_unit))
  FROM (SELECT hr.admin_switch_workspace(p_actor,p_unit,p_hospital_only) AS workspace) AS s
  CROSS JOIN LATERAL hr.roster_workspace_draft(p_unit,p_month,s.workspace->'people') AS d
  WHERE (s.workspace->>'selectedUnitId')::integer=p_unit
$function$;

-- Administrator shift type settings.
CREATE FUNCTION hr.admin_shift_type_overview()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE tree AS (
    SELECT d.department_id, ARRAY[d.sort_order::integer, d.department_id] AS path_order
    FROM hr.department AS d WHERE d.parent_id IS NULL
    UNION ALL
    SELECT d.department_id, t.path_order || ARRAY[d.sort_order::integer, d.department_id]
    FROM hr.department AS d JOIN tree AS t ON d.parent_id=t.department_id
  ), units AS (
    SELECT d.department_id, d.name, t.path_order
    FROM hr.department AS d JOIN tree AS t USING (department_id)
    WHERE (d.is_active AND EXISTS (
        SELECT 1 FROM hr.employee AS e WHERE e.department_id=d.department_id AND e.employment_status='active'
      ))
      OR EXISTS (SELECT 1 FROM hr.roster_shift_type AS s WHERE s.department_id=d.department_id)
  )
  SELECT jsonb_build_object(
    'units', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', u.department_id, 'name', u.name, 'label', hr.roster_review_unit_label(u.department_id),
      'mode', CASE WHEN hr.roster_unit_uses_own_shifts(u.department_id) THEN 'own' ELSE 'default' END,
      'activeCount', (SELECT count(*) FROM hr.roster_shift_type AS s WHERE s.department_id=u.department_id AND s.is_active)
    ) ORDER BY u.path_order) FROM units AS u), '[]'::jsonb),
    'shifts', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', s.shift_type_id, 'unitId', s.department_id, 'code', s.code, 'name', s.name, 'note', s.note,
      'active', s.is_active, 'revision', s.revision, 'sortOrder', s.sort_order,
      'segments', coalesce((
        SELECT jsonb_agg(jsonb_build_object('start', g.start_minute, 'end', g.end_minute) ORDER BY g.segment_no)
        FROM hr.roster_shift_type_segment AS g WHERE g.shift_type_version_id=s.active_version_id
      ), '[]'::jsonb),
      'usedDays', (SELECT count(*) FROM hr.roster_day AS d WHERE d.shift_type_id=s.shift_type_id)
    ) ORDER BY s.department_id NULLS FIRST, s.sort_order, s.code)
    FROM hr.roster_shift_type AS s WHERE s.kind='work' AND NOT s.legacy), '[]'::jsonb)
  )
$$;

CREATE FUNCTION hr.admin_shift_types(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;
  RETURN hr.admin_shift_type_overview();
END;
$$;

CREATE FUNCTION hr.admin_json_integer(p_value jsonb)
RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_value)='number' AND p_value::text ~ '^-?[0-9]{1,18}$' THEN p_value::text::bigint END
$$;

CREATE FUNCTION hr.admin_shift_type_minutes(p_value jsonb)
RETURNS integer[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_value)='array' AND jsonb_array_length(p_value) BETWEEN 1 AND 4
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_value) AS item
      WHERE hr.admin_json_integer(item) IS NULL OR hr.admin_json_integer(item) NOT BETWEEN 0 AND 2879)
    THEN ARRAY(SELECT item::text::integer FROM jsonb_array_elements(p_value) WITH ORDINALITY AS items(item,position)
      ORDER BY position) END
$$;

CREATE FUNCTION hr.admin_shift_type_save(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '3s' AS $$
DECLARE
  operator_id integer;
  operation text := p_request->>'action';
  target hr.roster_shift_type%ROWTYPE;
  source hr.roster_shift_type%ROWTYPE;
  unit_id integer;
  shift_code text;
  shift_name text;
  shift_note text;
  starts integer[];
  ends integer[];
  current_minutes int4range[];
  new_id bigint;
  target_position integer;
  neighbor_id bigint;
  step integer;
  stale constant jsonb := jsonb_build_object('status', 409, 'error', '班別已被其他人修改，請重新載入後再試。');
  missing constant jsonb := jsonb_build_object('status', 404, 'error', '找不到這個班別或單位。');
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  ELSIF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    OR coalesce(operation, '') NOT IN ('create','update','setActive','move','copyDefault','revertDefault') THEN
    RETURN jsonb_build_object('status', 422, 'error', '無法辨識要執行的班別操作。');
  END IF;

  -- The same lock serializes roster saves, so a shift never changes in the middle of one.
  PERFORM pg_advisory_xact_lock(8292,1);

  IF operation IN ('create','update') THEN
    shift_name := btrim(p_request->>'name');
    IF jsonb_typeof(p_request->'name') IS DISTINCT FROM 'string' OR char_length(shift_name) NOT BETWEEN 1 AND 20 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'name', 'error', '請填寫 1 到 20 字的名稱。');
    END IF;
    IF jsonb_typeof(p_request->'note') NOT IN ('string','null') THEN
      RETURN jsonb_build_object('status', 422, 'field', 'note', 'error', '備註最多 100 字。');
    END IF;
    shift_note := nullif(btrim(p_request->>'note'), '');
    IF char_length(shift_note) > 100 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'note', 'error', '備註最多 100 字。');
    END IF;
    starts := hr.admin_shift_type_minutes(p_request->'starts');
    ends := hr.admin_shift_type_minutes(p_request->'ends');
    IF starts IS NULL OR ends IS NULL OR cardinality(starts)<>cardinality(ends)
      OR EXISTS (SELECT 1 FROM unnest(starts,ends) AS part(first_minute,last_minute) WHERE first_minute>=last_minute)
      OR EXISTS (SELECT 1 FROM (
        SELECT first_minute, lag(last_minute) OVER (ORDER BY first_minute) AS previous_end
        FROM unnest(starts,ends) AS part(first_minute,last_minute)
      ) AS ordered WHERE first_minute < previous_end) THEN
      RETURN jsonb_build_object('status', 422, 'field', 'segments', 'error', '請填寫 1 到 4 段不重疊的時段，結束須晚於開始。');
    END IF;
    SELECT array_agg(first_minute ORDER BY first_minute), array_agg(last_minute ORDER BY first_minute)
    INTO starts, ends FROM unnest(starts,ends) AS part(first_minute,last_minute);
  END IF;

  IF operation IN ('create','copyDefault','revertDefault') THEN
    IF operation <> 'create' OR jsonb_typeof(p_request->'unitId') IS DISTINCT FROM 'null' THEN
      unit_id := hr.admin_json_integer(p_request->'unitId');
      IF NOT EXISTS (SELECT 1 FROM hr.department WHERE department_id=unit_id) THEN RETURN missing; END IF;
    END IF;
  ELSE
    SELECT * INTO target FROM hr.roster_shift_type
    WHERE shift_type_id=hr.admin_json_integer(p_request->'id') AND kind='work' AND NOT legacy FOR UPDATE;
    IF NOT FOUND THEN RETURN missing; END IF;
    IF target.revision IS DISTINCT FROM hr.admin_json_integer(p_request->'revision') THEN RETURN stale; END IF;
  END IF;

  IF operation = 'create' THEN
    shift_code := p_request->>'code';
    IF jsonb_typeof(p_request->'code') IS DISTINCT FROM 'string' OR shift_code !~ '^[A-Z][A-Z0-9:-]{0,11}$' THEN
      RETURN jsonb_build_object('status', 422, 'field', 'code',
        'error', '代號須以英文大寫開頭，可含英文、數字、「:」與「-」，最多 12 字元。');
    ELSIF unit_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM hr.roster_shift_type WHERE department_id IS NULL AND code=shift_code AND (kind='off' OR legacy)
    ) THEN
      RETURN jsonb_build_object('status', 422, 'field', 'code', 'error', '代號不可與例假、請假或舊版代號相同。');
    ELSIF EXISTS (SELECT 1 FROM hr.roster_shift_type WHERE department_id IS NOT DISTINCT FROM unit_id AND code=shift_code) THEN
      RETURN jsonb_build_object('status', 422, 'field', 'code', 'error', '這個範圍已有相同代號（含已停用的班別）。');
    END IF;
    INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order,note,updated_at,updated_by_employee_id)
    SELECT unit_id, shift_code, shift_name, 'work', coalesce(max(sort_order),0)+10, shift_note, statement_timestamp(), operator_id
    FROM hr.roster_shift_type WHERE department_id IS NOT DISTINCT FROM unit_id AND kind='work' AND NOT legacy
    RETURNING shift_type_id INTO new_id;
    PERFORM hr.roster_publish_shift_type_version(new_id, starts, ends, operator_id);

  ELSIF operation = 'update' THEN
    current_minutes := ARRAY(SELECT int4range(start_minute,end_minute) FROM hr.roster_shift_type_segment
      WHERE shift_type_version_id=target.active_version_id ORDER BY segment_no);
    IF current_minutes IS DISTINCT FROM ARRAY(SELECT int4range(first_minute,last_minute)
      FROM unnest(starts,ends) AS part(first_minute,last_minute) ORDER BY first_minute) THEN
      PERFORM hr.roster_publish_shift_type_version(target.shift_type_id, starts, ends, operator_id);
    END IF;
    UPDATE hr.roster_shift_type SET name=shift_name, note=shift_note, revision=revision+1,
      updated_at=statement_timestamp(), updated_by_employee_id=operator_id
    WHERE shift_type_id=target.shift_type_id;

  ELSIF operation = 'setActive' THEN
    IF jsonb_typeof(p_request->'active') IS DISTINCT FROM 'boolean' THEN
      RETURN jsonb_build_object('status', 422, 'error', '無法辨識要執行的班別操作。');
    ELSIF target.department_id IS NULL AND NOT (p_request->>'active')::boolean AND NOT EXISTS (
      SELECT 1 FROM hr.roster_shift_type WHERE department_id IS NULL AND kind='work' AND NOT legacy
        AND is_active AND shift_type_id<>target.shift_type_id
    ) THEN
      RETURN jsonb_build_object('status', 422, 'error', '預設班別至少要保留一個啟用中的班別。');
    END IF;
    UPDATE hr.roster_shift_type SET is_active=(p_request->>'active')::boolean, revision=revision+1,
      updated_at=statement_timestamp(), updated_by_employee_id=operator_id
    WHERE shift_type_id=target.shift_type_id;

  ELSIF operation = 'move' THEN
    IF coalesce(p_request->>'direction', '') NOT IN ('up','down') OR NOT target.is_active THEN
      RETURN jsonb_build_object('status', 422, 'error', '無法辨識要執行的班別操作。');
    END IF;
    step := CASE p_request->>'direction' WHEN 'up' THEN -1 ELSE 1 END;
    WITH ordered AS (
      SELECT shift_type_id, row_number() OVER (ORDER BY sort_order, code) AS position FROM hr.roster_shift_type
      WHERE department_id IS NOT DISTINCT FROM target.department_id AND kind='work' AND NOT legacy AND is_active
    )
    SELECT o.position, n.shift_type_id INTO target_position, neighbor_id
    FROM ordered AS o LEFT JOIN ordered AS n ON n.position=o.position+step
    WHERE o.shift_type_id=target.shift_type_id;
    IF neighbor_id IS NULL THEN
      RETURN jsonb_build_object('status', 422, 'error',
        CASE step WHEN -1 THEN '已經是第一個班別。' ELSE '已經是最後一個班別。' END);
    END IF;
    -- Renumber the active list so ties or gaps never block a swap.
    WITH ordered AS (
      SELECT shift_type_id, row_number() OVER (ORDER BY sort_order, code) AS position FROM hr.roster_shift_type
      WHERE department_id IS NOT DISTINCT FROM target.department_id AND kind='work' AND NOT legacy AND is_active
    ), placed AS (
      SELECT shift_type_id, shift_type_id IN (target.shift_type_id, neighbor_id) AS swapped,
        CASE shift_type_id WHEN target.shift_type_id THEN target_position+step
          WHEN neighbor_id THEN target_position ELSE position END AS position
      FROM ordered
    )
    UPDATE hr.roster_shift_type AS t SET sort_order=10*p.position,
      revision=CASE WHEN p.swapped THEN t.revision+1 ELSE t.revision END,
      updated_at=CASE WHEN p.swapped THEN statement_timestamp() ELSE t.updated_at END,
      updated_by_employee_id=CASE WHEN p.swapped THEN operator_id ELSE t.updated_by_employee_id END
    FROM placed AS p WHERE p.shift_type_id=t.shift_type_id;

  ELSIF operation = 'copyDefault' THEN
    IF hr.roster_unit_uses_own_shifts(unit_id) THEN
      RETURN jsonb_build_object('status', 409, 'error', '這個單位已有專屬班別，請重新載入。');
    END IF;
    FOR source IN SELECT * FROM hr.roster_shift_type
      WHERE department_id IS NULL AND kind='work' AND NOT legacy AND is_active ORDER BY sort_order, code
    LOOP
      starts := ARRAY(SELECT start_minute FROM hr.roster_shift_type_segment
        WHERE shift_type_version_id=source.active_version_id ORDER BY segment_no);
      ends := ARRAY(SELECT end_minute FROM hr.roster_shift_type_segment
        WHERE shift_type_version_id=source.active_version_id ORDER BY segment_no);
      SELECT * INTO target FROM hr.roster_shift_type WHERE department_id=unit_id AND code=source.code FOR UPDATE;
      IF FOUND THEN
        -- A retired unit shift with the same code is brought back instead of duplicated.
        current_minutes := ARRAY(SELECT int4range(start_minute,end_minute) FROM hr.roster_shift_type_segment
          WHERE shift_type_version_id=target.active_version_id ORDER BY segment_no);
        IF current_minutes IS DISTINCT FROM ARRAY(SELECT int4range(first_minute,last_minute)
          FROM unnest(starts,ends) AS part(first_minute,last_minute)) THEN
          PERFORM hr.roster_publish_shift_type_version(target.shift_type_id, starts, ends, operator_id);
        END IF;
        UPDATE hr.roster_shift_type SET is_active=true, name=source.name, note=source.note, sort_order=source.sort_order,
          revision=revision+1, updated_at=statement_timestamp(), updated_by_employee_id=operator_id
        WHERE shift_type_id=target.shift_type_id;
      ELSE
        INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order,note,updated_at,updated_by_employee_id)
        VALUES (unit_id, source.code, source.name, 'work', source.sort_order, source.note, statement_timestamp(), operator_id)
        RETURNING shift_type_id INTO new_id;
        PERFORM hr.roster_publish_shift_type_version(new_id, starts, ends, operator_id);
      END IF;
    END LOOP;

  ELSE
    IF NOT hr.roster_unit_uses_own_shifts(unit_id) THEN
      RETURN jsonb_build_object('status', 409, 'error', '這個單位已在使用預設班別，請重新載入。');
    END IF;
    UPDATE hr.roster_shift_type SET is_active=false, revision=revision+1,
      updated_at=statement_timestamp(), updated_by_employee_id=operator_id
    WHERE department_id=unit_id AND is_active;
  END IF;

  RETURN hr.admin_shift_type_overview();
END;
$$;

REVOKE ALL ON SEQUENCE hr.roster_shift_type_shift_type_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.roster_publish_shift_type_version(bigint,integer[],integer[],integer),
  hr.roster_unit_uses_own_shifts(integer), hr.roster_unit_shift_types(integer), hr.roster_resolve_shift(integer,text,text),
  hr.roster_shift_options(integer), hr.admin_shift_type_overview(), hr.admin_json_integer(jsonb),
  hr.admin_shift_type_minutes(jsonb), hr.admin_shift_types(bytea), hr.admin_shift_type_save(bytea,jsonb) FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.roster_shift_type_shift_type_id_seq FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.roster_publish_shift_type_version(bigint,integer[],integer[],integer),'
      'hr.roster_unit_uses_own_shifts(integer),hr.roster_unit_shift_types(integer),hr.roster_resolve_shift(integer,text,text),'
      'hr.roster_shift_options(integer),hr.admin_shift_type_overview(),hr.admin_json_integer(jsonb),'
      'hr.admin_shift_type_minutes(jsonb),hr.admin_shift_types(bytea),hr.admin_shift_type_save(bytea,jsonb) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.admin_shift_types(bytea), hr.admin_shift_type_save(bytea,jsonb) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
