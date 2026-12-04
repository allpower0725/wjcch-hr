-- Compensating script for 20261204135542_add_unit_shift_types.
-- Run as the database owner in one transaction (psql -1). It refuses to run while any
-- unit shift type is scheduled; move those days to default shifts or clear the drafts first.
-- Default shifts that were deactivated become active again, because the earlier schema has no such state.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_shift_type AS t USING (shift_type_id)
    WHERE t.department_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Unit shift types are scheduled; move those days to default shifts before rolling back'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

DROP FUNCTION hr.admin_shift_type_save(bytea,jsonb), hr.admin_shift_types(bytea),
  hr.admin_shift_type_minutes(jsonb), hr.admin_json_integer(jsonb), hr.admin_shift_type_overview(),
  hr.roster_shift_options(integer), hr.roster_resolve_shift(integer,text,text),
  hr.roster_unit_shift_types(integer), hr.roster_unit_uses_own_shifts(integer),
  hr.roster_publish_shift_type_version(bigint,integer[],integer[],integer);

ALTER TABLE hr.roster_shift_type_version DISABLE TRIGGER roster_protect_shift_type_version;
ALTER TABLE hr.roster_shift_type_segment DISABLE TRIGGER roster_protect_shift_type_segments;

UPDATE hr.roster_shift_type SET active_version_id=NULL WHERE department_id IS NOT NULL;
DELETE FROM hr.roster_shift_type_segment AS s
USING hr.roster_shift_type_version AS v, hr.roster_shift_type AS t
WHERE s.shift_type_version_id=v.shift_type_version_id AND v.shift_type_id=t.shift_type_id AND t.department_id IS NOT NULL;
DELETE FROM hr.roster_shift_type_version AS v USING hr.roster_shift_type AS t
WHERE v.shift_type_id=t.shift_type_id AND t.department_id IS NOT NULL;
DELETE FROM hr.roster_shift_type WHERE department_id IS NOT NULL;

ALTER TABLE hr.roster_shift_type_version ADD COLUMN shift_code text;
ALTER TABLE hr.roster_shift_type_segment ADD COLUMN shift_code text;
UPDATE hr.roster_shift_type_version AS v SET shift_code=t.code
FROM hr.roster_shift_type AS t WHERE t.shift_type_id=v.shift_type_id;
UPDATE hr.roster_shift_type_segment AS s SET shift_code=v.shift_code
FROM hr.roster_shift_type_version AS v WHERE v.shift_type_version_id=s.shift_type_version_id;

ALTER TABLE hr.roster_day
  DROP CONSTRAINT roster_day_shift_type_fkey,
  DROP CONSTRAINT roster_day_shift_version_fkey,
  DROP CONSTRAINT roster_day_shift_type_check;
DROP INDEX hr.ix_roster_day_shift_type;
ALTER TABLE hr.roster_day DROP COLUMN shift_type_id;

ALTER TABLE hr.roster_shift_type DROP CONSTRAINT roster_shift_type_active_version_fkey;
ALTER TABLE hr.roster_shift_type_segment DROP CONSTRAINT roster_shift_type_segment_version_fkey;
ALTER TABLE hr.roster_shift_type_version
  DROP CONSTRAINT roster_shift_type_version_shift_type_fkey,
  DROP CONSTRAINT roster_shift_type_version_shift_type_id_key;

ALTER TABLE hr.roster_shift_type
  DROP CONSTRAINT roster_shift_type_scope_code_key,
  DROP CONSTRAINT roster_shift_type_id_code_kind_key,
  DROP CONSTRAINT roster_shift_type_department_fkey,
  DROP CONSTRAINT roster_shift_type_updated_by_fkey,
  DROP CONSTRAINT roster_shift_type_code_check,
  DROP CONSTRAINT roster_shift_type_name_check,
  DROP CONSTRAINT roster_shift_type_note_check,
  DROP CONSTRAINT roster_shift_type_unit_scope_check,
  DROP CONSTRAINT roster_shift_type_pkey,
  ADD CONSTRAINT roster_shift_type_pkey PRIMARY KEY (code),
  ADD CONSTRAINT roster_shift_type_code_kind_key UNIQUE (code, kind);

ALTER TABLE hr.roster_shift_type_version
  ALTER COLUMN shift_code SET NOT NULL,
  ADD CONSTRAINT roster_shift_type_version_shift_code_fkey FOREIGN KEY (shift_code) REFERENCES hr.roster_shift_type(code),
  ADD CONSTRAINT roster_shift_type_version_shift_code_shift_type_version_id_key UNIQUE (shift_code, shift_type_version_id),
  DROP CONSTRAINT roster_shift_type_version_published_by_fkey,
  DROP COLUMN published_by_employee_id,
  DROP COLUMN shift_type_id;

ALTER TABLE hr.roster_shift_type_segment
  ALTER COLUMN shift_code SET NOT NULL,
  ADD CONSTRAINT roster_shift_type_segment_version_fkey FOREIGN KEY (shift_code, shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id);

ALTER TABLE hr.roster_shift_type
  ADD CONSTRAINT roster_shift_type_active_version_fkey FOREIGN KEY (code, active_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id),
  DROP COLUMN shift_type_id,
  DROP COLUMN department_id,
  DROP COLUMN is_active,
  DROP COLUMN note,
  DROP COLUMN revision,
  DROP COLUMN updated_at,
  DROP COLUMN updated_by_employee_id;

ALTER TABLE hr.roster_day
  ADD CONSTRAINT roster_day_shift_kind_fkey FOREIGN KEY (shift_code, day_kind) REFERENCES hr.roster_shift_type(code, kind),
  ADD CONSTRAINT roster_day_shift_version_fkey FOREIGN KEY (shift_code, shift_type_version_id)
    REFERENCES hr.roster_shift_type_version(shift_code, shift_type_version_id);

ALTER TABLE hr.roster_shift_type_version ENABLE TRIGGER roster_protect_shift_type_version;
ALTER TABLE hr.roster_shift_type_segment ENABLE TRIGGER roster_protect_shift_type_segments;

-- Function definitions as they were before 20261204135542 (pg_get_functiondef of the prior state).

CREATE OR REPLACE FUNCTION hr.roster_protect_shift_type_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_publish_shift_type_version(p_code text, p_starts integer[], p_ends integer[])
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_shift_options()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'code', t.code, 'name', t.name, 'kind', t.kind, 'legacy', t.legacy,
    'defaults', coalesce((
      SELECT jsonb_agg(jsonb_build_object('start', s.start_minute, 'end', s.end_minute) ORDER BY s.segment_no)
      FROM hr.roster_shift_type_segment AS s WHERE s.shift_type_version_id = t.active_version_id
    ), '[]'::jsonb)
  ) ORDER BY t.sort_order, t.code), '[]'::jsonb)
  FROM hr.roster_shift_type AS t
$function$
;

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
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_copy_version_days(p_source bigint, p_target bigint, p_omit integer[])
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$
;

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
  ) ORDER BY d.work_date),'[]'::jsonb)
  FROM hr.roster_day AS d WHERE d.version_id=p_version AND d.employee_id=p_employee
$function$
;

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
      LEFT JOIN hr.roster_shift_type AS t ON t.code=d.shift_code WHERE d.version_id=a.version_id
    ),'[]')
  );
END;
$function$
;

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
      LEFT JOIN hr.roster_shift_type AS t ON t.code=day->>'code'
    ),'[]')
  );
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
    'people',members,'days',days,'shifts',hr.roster_shift_options(),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_switch_draft(p_actor integer, p_unit integer, p_month date, p_hospital_only boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object('revision',d.revision,'days',d.days,'shifts',hr.roster_shift_options())
  FROM (SELECT hr.admin_switch_workspace(p_actor,p_unit,p_hospital_only) AS workspace) AS s
  CROSS JOIN LATERAL hr.roster_workspace_draft(p_unit,p_month,s.workspace->'people') AS d
  WHERE (s.workspace->>'selectedUnitId')::integer=p_unit
$function$
;

REVOKE ALL ON FUNCTION hr.roster_publish_shift_type_version(text,integer[],integer[]) FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.roster_publish_shift_type_version(text,integer[],integer[]) FROM %I', principal);
  END LOOP;
END;
$$;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version='20261204135542_add_unit_shift_types';
