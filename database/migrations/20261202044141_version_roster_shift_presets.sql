SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

CREATE TABLE hr.roster_shift_type_version (
  shift_type_version_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shift_code text NOT NULL REFERENCES hr.roster_shift_type(code),
  published_at timestamptz,
  UNIQUE (shift_code, shift_type_version_id)
);
ALTER TABLE hr.roster_shift_type_version ENABLE ROW LEVEL SECURITY;

ALTER TABLE hr.roster_shift_type
  ADD COLUMN active_version_id bigint,
  ADD CONSTRAINT roster_shift_type_active_version_fkey FOREIGN KEY (code, active_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id),
  ADD CONSTRAINT roster_shift_type_active_version_check CHECK (active_version_id IS NULL OR kind = 'work');

ALTER TABLE hr.roster_shift_type_segment ADD COLUMN shift_type_version_id bigint;

ALTER TABLE hr.roster_day
  ADD COLUMN shift_type_version_id bigint,
  ADD CONSTRAINT roster_day_shift_version_fkey FOREIGN KEY (shift_code, shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id),
  ADD CONSTRAINT roster_day_shift_version_check CHECK (
    shift_type_version_id IS NULL OR (day_kind = 'work' AND shift_code IS NOT NULL)
  );
CREATE INDEX ix_roster_day_shift_type_version ON hr.roster_day(shift_type_version_id)
  WHERE shift_type_version_id IS NOT NULL;

INSERT INTO hr.roster_shift_type_version(shift_code)
SELECT DISTINCT shift_code FROM hr.roster_shift_type_segment;

UPDATE hr.roster_shift_type_segment AS s SET shift_type_version_id=v.shift_type_version_id
FROM hr.roster_shift_type_version AS v WHERE v.shift_code=s.shift_code;

ALTER TABLE hr.roster_shift_type_segment
  ALTER COLUMN shift_type_version_id SET NOT NULL,
  DROP CONSTRAINT roster_shift_type_segment_pkey,
  DROP CONSTRAINT roster_shift_type_segment_shift_code_fkey,
  ADD CONSTRAINT roster_shift_type_segment_pkey PRIMARY KEY (shift_type_version_id, segment_no),
  ADD CONSTRAINT roster_shift_type_segment_version_fkey FOREIGN KEY (shift_code, shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id);

CREATE FUNCTION hr.roster_protect_shift_type_version()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Published roster shift versions are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;

  IF NEW.published_at IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM hr.roster_shift_type WHERE code=NEW.shift_code AND kind='work')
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
CREATE TRIGGER roster_protect_shift_type_version
  BEFORE INSERT OR UPDATE OR DELETE ON hr.roster_shift_type_version
  FOR EACH ROW EXECUTE FUNCTION hr.roster_protect_shift_type_version();

CREATE FUNCTION hr.roster_protect_shift_type_segments()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  version_ids bigint[];
BEGIN
  IF TG_OP = 'INSERT' THEN version_ids:=ARRAY[NEW.shift_type_version_id];
  ELSIF TG_OP = 'DELETE' THEN version_ids:=ARRAY[OLD.shift_type_version_id];
  ELSE version_ids:=ARRAY[OLD.shift_type_version_id,NEW.shift_type_version_id]; END IF;

  IF EXISTS (
    SELECT 1 FROM (
      SELECT published_at FROM hr.roster_shift_type_version
      WHERE shift_type_version_id=ANY(version_ids) ORDER BY shift_type_version_id FOR UPDATE
    ) AS locked WHERE published_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Published roster shift segments are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER roster_protect_shift_type_segments
  BEFORE INSERT OR UPDATE OR DELETE ON hr.roster_shift_type_segment
  FOR EACH ROW EXECUTE FUNCTION hr.roster_protect_shift_type_segments();

UPDATE hr.roster_shift_type_version SET published_at=statement_timestamp();
UPDATE hr.roster_shift_type AS t SET active_version_id=v.shift_type_version_id
FROM hr.roster_shift_type_version AS v WHERE v.shift_code=t.code;

CREATE FUNCTION hr.roster_publish_shift_type_version(p_code text,p_starts integer[],p_ends integer[])
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  new_version_id bigint;
BEGIN
  IF cardinality(p_starts) IS NULL OR cardinality(p_ends) IS NULL
    OR cardinality(p_starts) NOT BETWEEN 1 AND 1440 OR cardinality(p_starts)<>cardinality(p_ends) THEN
    RAISE EXCEPTION 'A shift preset requires matching start and end times' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(8292,1);
  PERFORM 1 FROM hr.roster_shift_type WHERE code=p_code AND kind='work' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'A shift preset requires a work shift code' USING ERRCODE = '22023'; END IF;

  INSERT INTO hr.roster_shift_type_version(shift_code) VALUES(p_code)
    RETURNING shift_type_version_id INTO new_version_id;
  INSERT INTO hr.roster_shift_type_segment(shift_code,shift_type_version_id,segment_no,start_minute,end_minute)
  SELECT p_code,new_version_id,row_number() OVER (ORDER BY first_minute),first_minute,last_minute
  FROM unnest(p_starts,p_ends) AS part(first_minute,last_minute);

  UPDATE hr.roster_shift_type_version SET published_at=statement_timestamp() WHERE shift_type_version_id=new_version_id;
  UPDATE hr.roster_shift_type SET active_version_id=new_version_id WHERE code=p_code;
  RETURN new_version_id;
END;
$$;

CREATE FUNCTION hr.roster_preset_segments(p_version bigint,p_day date)
RETURNS TABLE(segment_no integer,starts_at timestamptz,ends_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT s.segment_no,
    (p_day::timestamp + pg_catalog.make_interval(mins => s.start_minute)) AT TIME ZONE 'Asia/Taipei',
    (p_day::timestamp + pg_catalog.make_interval(mins => s.end_minute)) AT TIME ZONE 'Asia/Taipei'
  FROM hr.roster_shift_type_segment AS s WHERE s.shift_type_version_id=p_version
$$;

CREATE FUNCTION hr.roster_day_segments(p_day hr.roster_day)
RETURNS TABLE(roster_day_id bigint,segment_no integer,starts_at timestamptz,ends_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT p_day.roster_day_id,s.segment_no,s.starts_at,s.ends_at
  FROM hr.roster_preset_segments(p_day.shift_type_version_id,p_day.work_date) AS s
  WHERE p_day.shift_type_version_id IS NOT NULL
  UNION ALL
  SELECT s.roster_day_id,s.segment_no,s.starts_at,s.ends_at
  FROM hr.roster_shift_segment AS s
  WHERE p_day.shift_type_version_id IS NULL AND s.roster_day_id=p_day.roster_day_id
$$;

WITH matches AS (
  SELECT d.roster_day_id,t.active_version_id
  FROM hr.roster_day AS d JOIN hr.roster_shift_type AS t ON t.code=d.shift_code
  WHERE d.day_kind='work' AND t.active_version_id IS NOT NULL AND (
    SELECT jsonb_agg(jsonb_build_array(s.segment_no,s.starts_at,s.ends_at) ORDER BY s.segment_no)
    FROM hr.roster_shift_segment AS s WHERE s.roster_day_id=d.roster_day_id
  )=(
    SELECT jsonb_agg(jsonb_build_array(s.segment_no,s.starts_at,s.ends_at) ORDER BY s.segment_no)
    FROM hr.roster_preset_segments(t.active_version_id,d.work_date) AS s
  )
)
UPDATE hr.roster_day AS d SET shift_type_version_id=b.active_version_id
FROM matches AS b WHERE d.roster_day_id=b.roster_day_id;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d WHERE d.shift_type_version_id IS NOT NULL AND (
      SELECT jsonb_agg(jsonb_build_array(s.segment_no,s.starts_at,s.ends_at) ORDER BY s.segment_no)
      FROM hr.roster_shift_segment AS s WHERE s.roster_day_id=d.roster_day_id
    ) IS DISTINCT FROM (
      SELECT jsonb_agg(jsonb_build_array(s.segment_no,s.starts_at,s.ends_at) ORDER BY s.segment_no)
      FROM hr.roster_day_segments(d) AS s
    )
  ) THEN RAISE EXCEPTION 'Resolved roster times changed during backfill'; END IF;
END;
$$;

DELETE FROM hr.roster_shift_segment AS s USING hr.roster_day AS d
WHERE s.roster_day_id=d.roster_day_id AND d.shift_type_version_id IS NOT NULL;

REVOKE ALL ON TABLE hr.roster_shift_type_version FROM PUBLIC;
REVOKE ALL ON SEQUENCE hr.roster_shift_type_version_shift_type_version_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.roster_preset_segments(bigint,date),hr.roster_day_segments(hr.roster_day),
  hr.roster_publish_shift_type_version(text,integer[],integer[]),hr.roster_protect_shift_type_version(),
  hr.roster_protect_shift_type_segments() FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE hr.roster_shift_type_version FROM %I', principal);
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.roster_shift_type_version_shift_type_version_id_seq FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.roster_preset_segments(bigint,date),hr.roster_day_segments(hr.roster_day),'
      'hr.roster_publish_shift_type_version(text,integer[],integer[]),hr.roster_protect_shift_type_version(),'
      'hr.roster_protect_shift_type_segments() FROM %I', principal);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_shift_options()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'code', t.code, 'name', t.name, 'kind', t.kind, 'legacy', t.legacy,
    'defaults', coalesce((
      SELECT jsonb_agg(jsonb_build_object('start', s.start_minute, 'end', s.end_minute) ORDER BY s.segment_no)
      FROM hr.roster_shift_type_segment AS s WHERE s.shift_type_version_id = t.active_version_id
    ), '[]'::jsonb)
  ) ORDER BY t.sort_order, t.code), '[]'::jsonb)
  FROM hr.roster_shift_type AS t
$$;

CREATE OR REPLACE FUNCTION hr.roster_copy_version_days(p_source bigint,p_target bigint,p_omit integer[])
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $$
  WITH copied AS (
    INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,note,shift_type_version_id)
    SELECT p_target,employee_id,work_date,day_kind,shift_code,note,shift_type_version_id FROM hr.roster_day
    WHERE version_id=p_source AND NOT employee_id=ANY(p_omit)
    ON CONFLICT (version_id,employee_id,work_date) DO NOTHING
    RETURNING roster_day_id,employee_id,work_date
  )
  INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
  SELECT c.roster_day_id,s.segment_no,s.starts_at,s.ends_at FROM copied AS c
  JOIN hr.roster_day AS d USING(employee_id,work_date)
  JOIN hr.roster_shift_segment AS s ON s.roster_day_id=d.roster_day_id
  WHERE d.version_id=p_source AND d.shift_type_version_id IS NULL
$$;

CREATE OR REPLACE FUNCTION hr.roster_draft_save_impl(
  p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date,
  p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[],
  p_code text, p_note text, p_legacy boolean
)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  draft_id bigint;
  draft_revision integer;
  conflict_date date;
  requested_minutes int4range[];
  active_preset_id bigint;
  previous_presets jsonb;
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
    OR (p_code IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.roster_shift_type WHERE code = p_code AND kind = p_kind
    ))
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

  -- Serialize saves across unit and month boundaries for the same employee.
  PERFORM pg_advisory_xact_lock(8291, p_employee_id);
  SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
  WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
  FOR UPDATE;
  IF coalesce(draft_revision, 0) <> p_revision OR draft_revision = 2147483647 THEN RETURN stale; END IF;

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
    WHERE t.code=p_code AND t.active_version_id IS NOT NULL AND requested_minutes=ARRAY(
      SELECT int4range(s.start_minute,s.end_minute) FROM hr.roster_shift_type_segment AS s
      WHERE s.shift_type_version_id=t.active_version_id ORDER BY s.segment_no
    );

    -- Preserve an older preset when editing a note or saving its original times again.
    SELECT jsonb_object_agg(d.work_date,d.shift_type_version_id) INTO previous_presets
    FROM hr.roster_day AS d WHERE d.version_id=draft_id AND d.employee_id=p_employee_id
      AND d.work_date=ANY(p_dates) AND d.shift_code=p_code AND d.shift_type_version_id IS NOT NULL
      AND requested_minutes=ARRAY(
        SELECT int4range(s.start_minute,s.end_minute) FROM hr.roster_shift_type_segment AS s
        WHERE s.shift_type_version_id=d.shift_type_version_id ORDER BY s.segment_no
      );
  END IF;

  DELETE FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id AND work_date = ANY(p_dates);
  IF p_kind IS NOT NULL THEN
    WITH added AS (
      INSERT INTO hr.roster_day (version_id, employee_id, work_date, day_kind, shift_code, note, shift_type_version_id)
      SELECT draft_id, p_employee_id, day, p_kind, p_code, nullif(btrim(p_note), ''),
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
$$;

CREATE OR REPLACE FUNCTION hr.roster_member_snapshot(p_version bigint,p_employee integer)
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
      ) ORDER BY s.segment_no) FROM hr.roster_day_segments(d) AS s
    ),'[]'::jsonb)
  ) ORDER BY d.work_date),'[]'::jsonb)
  FROM hr.roster_day AS d WHERE d.version_id=p_version AND d.employee_id=p_employee
$$;

CREATE OR REPLACE FUNCTION hr.roster_member_submit(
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

  INSERT INTO hr.roster_member_submission(department_id,month_start,employee_id,version_id,submitted_by,is_late,snapshot)
  VALUES (p_unit,p_month,p_employee,draft.version_id,p_actor,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),days)
  RETURNING submission_id INTO submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action) VALUES (submission,p_actor,'submit');
  RETURN jsonb_build_object('submissionId',submission::text);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_version_issue(p_version bigint)
RETURNS text LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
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
  SELECT d.work_date INTO conflict
  FROM hr.roster_day AS d CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
  JOIN hr.roster_day AS other ON other.employee_id=d.employee_id AND other.work_date BETWEEN d.work_date-1 AND d.work_date+1
  JOIN hr.roster_version AS ov ON ov.version_id=other.version_id
  CROSS JOIN LATERAL hr.roster_day_segments(other) AS os
  WHERE d.version_id=p_version AND ov.status IN ('draft','submitted','effective')
    AND (other.version_id<>p_version OR s.roster_day_id<os.roster_day_id
      OR (s.roster_day_id=os.roster_day_id AND s.segment_no<os.segment_no))
    AND NOT (ov.status='effective' AND ov.department_id=v.department_id AND ov.month_start=v.month_start AND ov.version_id<>p_version)
    AND hr.roster_paid_ranges(d.shift_code,d.work_date,s.starts_at,s.ends_at)
      && hr.roster_paid_ranges(other.shift_code,other.work_date,os.starts_at,os.ends_at)
  LIMIT 1;
  IF FOUND THEN RETURN '班次在 ' || to_char(conflict,'YYYY-MM-DD') || ' 發生重疊，請核對後重送。'; END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_detail_before_packets(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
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
      LEFT JOIN hr.roster_shift_type AS t ON t.code=d.shift_code WHERE d.version_id=a.version_id
    ),'[]')
  );
END;
$$;

RESET ROLE;
