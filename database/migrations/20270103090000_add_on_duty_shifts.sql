SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 值班: an extra on a day that already has a shift or a day off, counted by the time only.
-- * hr.roster_shift_type.is_duty marks a unit's 值班 among its shifts; it never becomes a shift of its own on a day.
-- * hr.roster_day.duty_version_id keeps the 值班 on a day with the times it had when it was planned.
-- * Changed functions keep their signatures and grants. Rosters without 值班 read, compare and send as before.
-- * Working hours, allowances, punches, staffing and overlaps do not look at it.
-- * No roster or shift is changed.
ALTER TABLE hr.roster_shift_type ADD COLUMN is_duty boolean NOT NULL DEFAULT false;
ALTER TABLE hr.roster_shift_type ADD CONSTRAINT roster_shift_type_duty_check CHECK (NOT is_duty OR kind = 'work');
ALTER TABLE hr.roster_day ADD COLUMN duty_version_id bigint;
ALTER TABLE hr.roster_day ADD CONSTRAINT roster_day_duty_version_fkey FOREIGN KEY (duty_version_id)
  REFERENCES hr.roster_shift_type_version(shift_type_version_id);
CREATE INDEX ix_roster_day_duty_version ON hr.roster_day (duty_version_id) WHERE duty_version_id IS NOT NULL;

-- A unit that only adds 值班 still uses the hospital's shifts.
CREATE OR REPLACE FUNCTION hr.roster_unit_uses_own_shifts(p_unit integer)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_shift_type
    WHERE department_id=p_unit AND is_active AND kind='work' AND NOT is_duty
  )
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_unit_shift_types(p_unit integer)
 RETURNS SETOF roster_shift_type
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT t.* FROM hr.roster_shift_type AS t
  WHERE t.is_active AND NOT t.legacy AND (
    (t.kind='off' AND t.department_id IS NULL)
    OR (t.kind='work' AND NOT t.is_duty AND t.department_id IS NOT DISTINCT FROM
      (SELECT p_unit WHERE hr.roster_unit_uses_own_shifts(p_unit)))
  )
$function$
;

-- Kind duty finds the unit's 值班 of that code.
CREATE OR REPLACE FUNCTION hr.roster_resolve_shift(p_unit integer, p_code text, p_kind text)
 RETURNS bigint
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT shift_type_id FROM (
    SELECT t.shift_type_id, 0 AS priority FROM hr.roster_unit_shift_types(p_unit) AS t
    WHERE t.code=p_code AND t.kind=p_kind
    UNION ALL
    SELECT t.shift_type_id, 0 FROM hr.roster_shift_type AS t
    WHERE p_kind='duty' AND t.is_duty AND t.is_active AND t.department_id=p_unit AND t.code=p_code
    UNION ALL
    SELECT t.shift_type_id, 1 FROM hr.roster_shift_type AS t
    WHERE t.legacy AND t.department_id IS NULL AND t.code=p_code AND t.kind=p_kind
  ) AS found ORDER BY priority LIMIT 1
$function$
;

-- 值班 is listed with a kind of its own, so nothing takes it for a shift.
CREATE OR REPLACE FUNCTION hr.roster_shift_options(p_unit integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  WITH listed AS (
    SELECT t.*, s.shift_type_id IS NOT NULL OR (t.is_duty AND t.is_active AND t.department_id IS NOT DISTINCT FROM p_unit) AS selectable
    FROM hr.roster_shift_type AS t
    LEFT JOIN hr.roster_unit_shift_types(p_unit) AS s USING (shift_type_id)
    WHERE s.shift_type_id IS NOT NULL OR t.legacy OR (t.is_duty AND t.is_active AND t.department_id=p_unit) OR EXISTS (
      SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_version AS v USING (version_id)
      WHERE d.shift_type_id=t.shift_type_id AND v.department_id=p_unit
    ) OR (t.is_duty AND EXISTS (
      SELECT 1 FROM hr.roster_shift_type_version AS x JOIN hr.roster_day AS d ON d.duty_version_id=x.shift_type_version_id
      JOIN hr.roster_version AS v USING (version_id) WHERE x.shift_type_id=t.shift_type_id AND v.department_id=p_unit
    ))
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', t.shift_type_id, 'code', t.code, 'name', t.name, 'kind', CASE WHEN t.is_duty THEN 'duty' ELSE t.kind END, 'legacy', t.legacy,
    'departmentId', t.department_id, 'selectable', t.selectable, 'note', t.note,
    'defaults', coalesce((
      SELECT jsonb_agg(jsonb_build_object('start', s.start_minute, 'end', s.end_minute) ORDER BY s.segment_no)
      FROM hr.roster_shift_type_segment AS s WHERE s.shift_type_version_id = t.active_version_id
    ), '[]'::jsonb)
  ) ORDER BY NOT t.selectable, t.legacy, t.sort_order, t.code), '[]'::jsonb)
  FROM listed AS t
$function$
;

CREATE OR REPLACE FUNCTION hr.admin_shift_type_overview()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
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
      'activeCount', (SELECT count(*) FROM hr.roster_shift_type AS s WHERE s.department_id=u.department_id AND s.is_active AND NOT s.is_duty)
    ) ORDER BY u.path_order) FROM units AS u), '[]'::jsonb),
    'shifts', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', s.shift_type_id, 'unitId', s.department_id, 'code', s.code, 'name', s.name, 'note', s.note,
      'active', s.is_active, 'duty', s.is_duty, 'revision', s.revision, 'sortOrder', s.sort_order,
      'segments', coalesce((
        SELECT jsonb_agg(jsonb_build_object('start', g.start_minute, 'end', g.end_minute) ORDER BY g.segment_no)
        FROM hr.roster_shift_type_segment AS g WHERE g.shift_type_version_id=s.active_version_id
      ), '[]'::jsonb),
      'usedDays', CASE WHEN s.is_duty THEN (SELECT count(*) FROM hr.roster_shift_type_version AS x
        JOIN hr.roster_day AS d ON d.duty_version_id=x.shift_type_version_id WHERE x.shift_type_id=s.shift_type_id)
        ELSE (SELECT count(*) FROM hr.roster_day AS d WHERE d.shift_type_id=s.shift_type_id) END
    ) ORDER BY s.department_id NULLS FIRST, s.sort_order, s.code)
    FROM hr.roster_shift_type AS s WHERE s.kind='work' AND NOT s.legacy), '[]'::jsonb)
  )
$function$
;

-- 值班 is set when it is added and stays: a unit's own, with one stretch of time.
CREATE OR REPLACE FUNCTION hr.admin_shift_type_save(p_login bytea, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET lock_timeout TO '3s'
AS $function$
DECLARE
  operator_id integer;
  operation text := p_request->>'action';
  target hr.roster_shift_type%ROWTYPE;
  source hr.roster_shift_type%ROWTYPE;
  unit_id integer;
  shift_code text;
  shift_name text;
  shift_note text;
  duty boolean := false;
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
    IF coalesce(jsonb_typeof(p_request->'duty'), 'boolean') <> 'boolean' THEN
      RETURN jsonb_build_object('status', 422, 'error', '無法辨識要執行的班別操作。');
    END IF;
    duty := coalesce((p_request->>'duty')::boolean, false);
    IF duty AND unit_id IS NULL THEN
      RETURN jsonb_build_object('status', 422, 'error', '值班只能在單位的班別中新增。');
    END IF;
  ELSIF operation = 'update' THEN
    duty := target.is_duty;
  END IF;
  IF duty AND cardinality(starts) <> 1 THEN
    RETURN jsonb_build_object('status', 422, 'field', 'segments', 'error', '值班只能有一段時段。');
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
    ELSIF duty AND EXISTS (SELECT 1 FROM hr.roster_shift_type WHERE department_id IS NULL AND code=shift_code) THEN
      RETURN jsonb_build_object('status', 422, 'field', 'code', 'error', '值班代號不可與預設班別相同。');
    ELSIF EXISTS (SELECT 1 FROM hr.roster_shift_type WHERE department_id IS NOT DISTINCT FROM unit_id AND code=shift_code) THEN
      RETURN jsonb_build_object('status', 422, 'field', 'code', 'error', '這個範圍已有相同代號（含已停用的班別）。');
    END IF;
    INSERT INTO hr.roster_shift_type(department_id,code,name,kind,sort_order,note,updated_at,updated_by_employee_id,is_duty)
    SELECT unit_id, shift_code, shift_name, 'work', coalesce(max(sort_order),0)+10, shift_note, statement_timestamp(), operator_id, duty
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
        AND is_duty=target.is_duty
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
        AND is_duty=target.is_duty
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
      IF target.is_duty THEN
        RAISE EXCEPTION USING ERRCODE='P7160', MESSAGE='這個單位的值班代號「' || source.code || '」和預設班別相同，不能複製。';
      ELSIF FOUND THEN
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
    WHERE department_id=unit_id AND is_active AND NOT is_duty;
  END IF;

  RETURN hr.admin_shift_type_overview();
EXCEPTION WHEN SQLSTATE 'P7160' THEN
  RETURN jsonb_build_object('status', 409, 'error', SQLERRM);
END;
$function$
;

-- A day with 值班 says so; every other day stays as it was, with the same content key.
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
  || CASE WHEN d.duty_version_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('duty',(SELECT jsonb_build_object('code',t.code,'shiftId',t.shift_type_id,
        'start',min(s.start_minute),'end',max(s.end_minute))
      FROM hr.roster_shift_type_version AS x JOIN hr.roster_shift_type AS t USING(shift_type_id)
      JOIN hr.roster_shift_type_segment AS s USING(shift_type_version_id)
      WHERE x.shift_type_version_id=d.duty_version_id GROUP BY t.shift_type_id)) END
  ORDER BY d.work_date),'[]'::jsonb)
  FROM hr.roster_day AS d WHERE d.version_id=p_version AND d.employee_id=p_employee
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

-- p_code names the shift and, after a plus sign, the 值班 added to it: B+DUTY.
CREATE OR REPLACE FUNCTION hr.roster_draft_save(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  -- 特休假 and 補休假 take 8 hours a day off the person's balance of that leave.
  leave constant text := CASE WHEN p_kind='off' THEN CASE split_part(p_code,'+',1) WHEN 'AL' THEN '特休' WHEN 'CL' THEN '補休' END END;
  leave_code constant text := split_part(p_code,'+',1);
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

  -- 請假 and 調班 take a person's lock before the roster's; planning 特休假 or 補休假 does too, so no hour is used twice.
  IF leave IS NOT NULL THEN PERFORM pg_advisory_xact_lock(7101,p_employee_id); END IF;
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

  IF leave IS NULL THEN
    RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
  END IF;

  balance:=CASE leave_code WHEN 'CL' THEN hr.comp_leave_balance(p_employee_id) ELSE hr.annual_leave_balance(p_employee_id) END;
  IF leave_code='AL' AND NOT coalesce((balance->>'set')::boolean,false) THEN
    RETURN hr.roster_approval_error(422,'尚未設定特休起始餘額，請洽人事。');
  END IF;
  -- The balance leaves out drafts of past months, so their days of this leave are counted here.
  before_minutes:=(balance->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
    SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
      AND d.day_kind='off' AND d.shift_code=leave_code) ELSE 0 END;
  BEGIN
    result:=hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
    IF result?'error' THEN RETURN result; END IF;
    balance:=CASE leave_code WHEN 'CL' THEN hr.comp_leave_balance(p_employee_id) ELSE hr.annual_leave_balance(p_employee_id) END;
    after_minutes:=(balance->>'availableMinutes')::integer - CASE WHEN past THEN 480*(
      SELECT count(*) FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
      WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status='draft' AND d.employee_id=p_employee_id
        AND d.day_kind='off' AND d.shift_code=leave_code) ELSE 0 END;
    -- Saving days already planned again, with another note, stays possible when the balance has fallen below zero.
    IF after_minutes<0 AND after_minutes<before_minutes THEN RAISE EXCEPTION USING ERRCODE='P7105'; END IF;
  EXCEPTION WHEN SQLSTATE 'P7105' THEN
    after_minutes:=greatest(cardinality(p_dates)+floor(after_minutes/480.0)::integer,0);
    RETURN hr.roster_approval_error(422,CASE WHEN after_minutes=0 THEN leave || '餘額不足 8 小時，不能排' || leave || '假。'
      ELSE leave || '餘額不足，這次最多可排 ' || after_minutes || ' 天。' END);
  END;
  RETURN result;
END;
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_draft_save_impl(p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date, p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[], p_code text, p_note text, p_legacy boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_code constant text := split_part(p_code, '+', 1);
  duty_code constant text := nullif(split_part(p_code, '+', 2), '');
  active_duty_id bigint;
  previous_duties jsonb;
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
    OR (p_kind IS NULL AND (v_code IS NOT NULL OR p_note IS NOT NULL))
    OR (p_kind IS NOT NULL AND NOT p_legacy AND v_code IS NULL)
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

  IF v_code IS NOT NULL THEN shift_id := hr.roster_resolve_shift(p_unit_id, v_code, p_kind); END IF;

  -- Serialize saves across unit and month boundaries for the same employee.
  PERFORM pg_advisory_xact_lock(8291, p_employee_id);
  SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
  WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
  FOR UPDATE;
  IF coalesce(draft_revision, 0) <> p_revision OR draft_revision = 2147483647 THEN RETURN stale; END IF;

  -- A code outside the unit's list is accepted only when every date already uses that same shift.
  IF v_code IS NOT NULL AND shift_id IS NULL THEN
    SELECT CASE WHEN count(*) = cardinality(p_dates) AND count(DISTINCT d.shift_type_id) = 1
      THEN min(d.shift_type_id) END INTO shift_id
    FROM hr.roster_day AS d WHERE d.version_id = draft_id AND d.employee_id = p_employee_id
      AND d.work_date = ANY(p_dates) AND d.shift_code = v_code AND d.day_kind = p_kind;
    IF shift_id IS NULL THEN RETURN invalid; END IF;
  END IF;

  -- 值班 keeps the times it had on a day that has it already; otherwise it takes those the unit gives it now.
  IF duty_code IS NOT NULL THEN
    SELECT t.active_version_id INTO active_duty_id FROM hr.roster_shift_type AS t
    WHERE t.shift_type_id = hr.roster_resolve_shift(p_unit_id, duty_code, 'duty');
    SELECT jsonb_object_agg(d.work_date, d.duty_version_id) INTO previous_duties
    FROM hr.roster_day AS d JOIN hr.roster_shift_type_version AS x ON x.shift_type_version_id = d.duty_version_id
    JOIN hr.roster_shift_type AS t ON t.shift_type_id = x.shift_type_id
    WHERE d.version_id = draft_id AND d.employee_id = p_employee_id AND d.work_date = ANY(p_dates) AND t.code = duty_code;
    IF active_duty_id IS NULL AND EXISTS (
      SELECT 1 FROM unnest(p_dates) AS day WHERE previous_duties->>day::text IS NULL
    ) THEN RETURN jsonb_build_object('status', 422, 'error', '這個值班已不能使用，請重新載入。'); END IF;
  END IF;

  IF p_legacy AND EXISTS (
    SELECT 1 FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id
      AND work_date = ANY(p_dates) AND (shift_code IS NOT NULL OR note IS NOT NULL OR duty_version_id IS NOT NULL)
  ) THEN
    RETURN jsonb_build_object('status', 409, 'error', '請重新載入新版班表，再修改已登記的班次。');
  END IF;

  IF p_kind = 'work' THEN
    WITH proposed AS MATERIALIZED (
      SELECT day, paid.period
      FROM unnest(p_dates) AS day
      CROSS JOIN unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      CROSS JOIN LATERAL unnest(hr.roster_paid_ranges(v_code, day,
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
      INSERT INTO hr.roster_day (version_id, employee_id, work_date, day_kind, shift_code, shift_type_id, note, shift_type_version_id,
        duty_version_id)
      SELECT draft_id, p_employee_id, day, p_kind, v_code, shift_id, nullif(btrim(p_note), ''),
        coalesce((previous_presets->>day::text)::bigint,active_preset_id),
        coalesce((previous_duties->>day::text)::bigint,active_duty_id)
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

-- A whole shift on leave says whether its 值班 went to the 代班人 (covered) or needs someone (open); it stays with the one on leave until the 代班人 is approved.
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

-- 值班 may change on a day 請假 was asked for: it has to go to someone else.
CREATE OR REPLACE FUNCTION hr.roster_unit_sheet_check(p_version bigint)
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
      AND (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(p_version, k.employee_id)) AS day
          WHERE (day->>'date')::date = k.work_date)
        IS DISTINCT FROM
        (SELECT day - 'note' - 'shiftId' - 'duty' FROM jsonb_array_elements(hr.roster_member_snapshot(f.version_id, k.employee_id)) AS day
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

CREATE OR REPLACE FUNCTION hr.roster_effective_day(p_employee integer, p_date date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT coalesce((
    SELECT jsonb_build_object('employeeId', d.employee_id, 'date', d.work_date, 'versionId', v.version_id::text,
      'departmentId', v.department_id, 'monthStart', v.month_start, 'kind', d.day_kind, 'code', d.shift_code,
      'name', t.name, 'shiftTypeId', d.shift_type_id, 'shiftTypeVersionId', d.shift_type_version_id,
      'segments', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'start', to_char(s.starts_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
            'end', to_char(s.ends_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'))
          ORDER BY s.starts_at, s.segment_no)
        FROM hr.roster_day_segments(d) AS s
      ), '[]'::jsonb))
      || CASE WHEN d.duty_version_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('duty', (SELECT jsonb_build_object('versionId',d.duty_version_id,'name',t.name,'code',t.code,'shiftId',t.shift_type_id,
        'start',min(s.start_minute),'end',max(s.end_minute))
      FROM hr.roster_shift_type_version AS x JOIN hr.roster_shift_type AS t USING(shift_type_id)
      JOIN hr.roster_shift_type_segment AS s USING(shift_type_version_id)
      WHERE x.shift_type_version_id=d.duty_version_id GROUP BY t.shift_type_id)) END
    FROM hr.roster_day AS d
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    LEFT JOIN hr.roster_shift_type AS t ON t.shift_type_id = d.shift_type_id
    WHERE d.employee_id = p_employee AND d.work_date = p_date AND v.status = 'effective'
    ORDER BY v.effective_at DESC, v.version_id DESC
    LIMIT 1
  ), (
    SELECT jsonb_build_object('employeeId', p_employee, 'date', p_date, 'versionId', v.version_id::text,
      'departmentId', v.department_id, 'monthStart', v.month_start, 'kind', 'off', 'code', NULL, 'name', NULL,
      'shiftTypeId', NULL, 'shiftTypeVersionId', NULL, 'segments', '[]'::jsonb, 'unscheduled', true)
    FROM hr.roster_version AS v
    WHERE v.status = 'effective' AND v.month_start = date_trunc('month', p_date)::date
      AND EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.version_id = v.version_id AND d.employee_id = p_employee)
    ORDER BY v.effective_at DESC, v.version_id DESC
    LIMIT 1
  ))
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_day_content(p_day jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code', 'shiftTypeId', p_day->'shiftTypeId',
    'shiftTypeVersionId', p_day->'shiftTypeVersionId', 'segments', p_day->'segments',
    'unscheduled', p_day->'unscheduled')
    || CASE WHEN p_day ? 'duty' THEN jsonb_build_object('dutyVersionId', p_day->'duty'->'versionId') ELSE '{}'::jsonb END
$function$
;

CREATE OR REPLACE FUNCTION hr.roster_day_label(p_day jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
  -- 調班 and 代班 are read by colleagues, who see a day off as 休假 whatever it is.
  SELECT (CASE WHEN jsonb_typeof(p_day) = 'object' AND p_day->>'kind' = 'off' THEN
      '{"kind":"off","code":null,"name":"休假","start":null,"end":null}'::jsonb
    WHEN jsonb_typeof(p_day) = 'object' THEN jsonb_build_object('kind', p_day->'kind', 'code', p_day->'code',
    'name', p_day->'name', 'start', p_day->'segments'->0->'start', 'end', p_day->'segments'->-1->'end') END)
    || CASE WHEN p_day ? 'duty' THEN jsonb_build_object('duty', (p_day->'duty') - 'versionId' - 'shiftId') ELSE '{}'::jsonb END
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
  item jsonb;
  target bigint;
BEGIN
  FOR person IN
    SELECT DISTINCT (c->>'employeeId')::integer FROM jsonb_array_elements(p_changes) AS c ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7101, person);
  END LOOP;
  PERFORM pg_advisory_xact_lock(8292, 1);

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) AS c
    JOIN hr.roster_day AS d ON d.employee_id = (c->>'employeeId')::integer
    JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE v.status IN ('draft', 'submitted') AND v.month_start = date_trunc('month', (c->>'date')::date)::date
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

-- A 代班人 for the whole shift takes its 值班 too; for part of it, the 值班 stays. One already theirs that day stays theirs.
CREATE OR REPLACE FUNCTION hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer, p_starts timestamp with time zone DEFAULT NULL::timestamp with time zone, p_ends timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_date date := (p_shift->>'date')::date;
  mine jsonb;
  theirs jsonb;
  v_after jsonb;
  v_changes jsonb;
  problem text;
BEGIN
  IF v_date < today THEN
    problem := '代班的班次不能早於今天。';
  ELSIF p_substitute = p_employee THEN
    problem := '不能指定自己為代班人。';
  ELSIF NOT EXISTS (SELECT 1 FROM hr.employee WHERE employee_id = p_substitute AND employment_status = 'active') THEN
    problem := '找不到可代班的在職同仁。';
  ELSIF NOT EXISTS (
    SELECT 1 FROM hr.employee AS c JOIN hr.employee AS e ON e.department_id = c.department_id
    WHERE c.employee_id = p_substitute AND e.employee_id = p_employee
  ) THEN
    problem := '代班人要和你同單位。';
  ELSIF EXISTS (
    SELECT 1 FROM hr.leave_request AS l JOIN hr.approval_case AS a ON a.case_id = l.case_id
    WHERE l.employee_id = p_substitute AND l.by_day AND a.status IN ('submitted', 'approved')
      AND NOT isempty(hr.leave_taken(l, v_date))
  ) THEN
    problem := '代班人這天已有長假申請，不能代班。';
  ELSE
    theirs := hr.roster_effective_day(p_substitute, v_date);
    problem := CASE WHEN theirs IS NULL THEN '代班人這天沒有已生效的班表。'
      WHEN theirs->>'kind' = 'work' THEN '代班人這天已有班，不能代班。' END;
  END IF;
  IF problem IS NOT NULL THEN
    RETURN jsonb_build_object('changes', '[]'::jsonb, 'problem', problem);
  END IF;
  mine := hr.roster_effective_day(p_employee, v_date);
  v_after := mine;
  IF p_shift->>'whole' = 'false' AND p_starts IS NOT NULL AND p_ends IS NOT NULL THEN
    v_after := (mine - 'duty') || jsonb_build_object('shiftTypeVersionId', NULL, 'segments', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'start', to_char(greatest(g.starts_at, p_starts) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
          'end', to_char(least(g.ends_at, p_ends) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'))
        ORDER BY g.starts_at)
      FROM (
        SELECT (x->>'start')::timestamptz AS starts_at, (x->>'end')::timestamptz AS ends_at
        FROM jsonb_array_elements(mine->'segments') AS x
      ) AS g
      WHERE g.starts_at < p_ends AND g.ends_at > p_starts), '[]'::jsonb));
  END IF;
  IF theirs ? 'duty' THEN
    IF v_after ? 'duty' THEN
      RETURN jsonb_build_object('changes', '[]'::jsonb, 'problem', '代班人這天已有值班，不能再接這班的值班。');
    END IF;
    v_after := v_after || jsonb_build_object('duty', theirs->'duty');
  END IF;
  v_changes := jsonb_build_array(jsonb_build_object('employeeId', p_substitute, 'date', v_date, 'before', theirs,
    'after', v_after));
  IF hr.roster_case_overlap(v_changes) THEN
    problem := '代班後會和代班人前後一天的班重疊。';
  END IF;
  RETURN jsonb_build_object('changes', v_changes, 'problem', problem);
END;
$function$
;

RESET ROLE;
