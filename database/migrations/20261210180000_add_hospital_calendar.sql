SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Hospital calendar: holidays, events and announcements that every signed-in employee can see. People who may use the
-- "hospital_calendar" feature (院級、部級、系統管理者 by default, or granted one by one) change them through one
-- checked entry point, which only takes holidays for now. Entries are never removed: deleting one marks it, and every
-- new entry, change and deletion lands in a history, whoever made it. The entry point names the person in the
-- transaction; a direct change in the database names nobody. Monthly days off and hours are counted by the web page
-- from the holiday dates. The only existing table touched is hr.access_feature, which gains one feature.

CREATE TABLE hr.calendar_entry (
  entry_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('holiday', 'event', 'announcement')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 40 AND title !~ '^[\s　]|[\s　]$'),
  start_date date NOT NULL,
  end_date date NOT NULL,
  start_time time(0),
  end_time time(0),
  location text CHECK (char_length(location) BETWEEN 1 AND 40),
  content text CHECK (char_length(content) BETWEEN 1 AND 1000),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  deleted_at timestamptz,
  deleted_by_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  CONSTRAINT calendar_entry_dates_check CHECK (start_date <= end_date AND end_date - start_date <= 365
    AND start_date >= DATE '2000-01-01' AND end_date <= DATE '2099-12-31'),
  CONSTRAINT calendar_entry_time_check CHECK (
    (start_time IS NULL OR (start_time < TIME '24:00' AND extract(second FROM start_time) = 0
      AND extract(minute FROM start_time)::integer % 10 = 0))
    AND (end_time IS NULL OR (end_time < TIME '24:00' AND extract(second FROM end_time) = 0
      AND extract(minute FROM end_time)::integer % 10 = 0))),
  CONSTRAINT calendar_entry_holiday_check CHECK (kind <> 'holiday' OR (start_date = end_date AND char_length(title) <= 20
    AND start_time IS NULL AND end_time IS NULL AND location IS NULL AND content IS NULL)),
  CONSTRAINT calendar_entry_event_check CHECK (kind <> 'event' OR ((start_time IS NULL) = (end_time IS NULL)
    AND (start_date < end_date OR start_time IS NULL OR start_time < end_time))),
  CONSTRAINT calendar_entry_announcement_check CHECK (kind <> 'announcement' OR (content IS NOT NULL
    AND start_time IS NULL AND end_time IS NULL AND location IS NULL)),
  CONSTRAINT calendar_entry_deleted_check CHECK (deleted_by_employee_id IS NULL OR deleted_at IS NOT NULL)
);
-- One holiday a day; the counts of days off rely on it.
CREATE UNIQUE INDEX uq_calendar_entry_holiday_date ON hr.calendar_entry(start_date)
  WHERE kind = 'holiday' AND deleted_at IS NULL;
CREATE INDEX ix_calendar_entry_dates ON hr.calendar_entry(start_date, end_date) WHERE deleted_at IS NULL;
ALTER TABLE hr.calendar_entry ENABLE ROW LEVEL SECURITY;

CREATE TABLE hr.calendar_entry_change (
  change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id bigint NOT NULL REFERENCES hr.calendar_entry(entry_id) ON DELETE RESTRICT,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL CHECK (action IN ('created', 'updated', 'deleted')),
  actor_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  changes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(changes) = 'array')
);
CREATE INDEX ix_calendar_entry_change_entry ON hr.calendar_entry_change(entry_id, occurred_at DESC, change_id DESC);
CREATE INDEX ix_calendar_entry_change_actor ON hr.calendar_entry_change(actor_employee_id)
  WHERE actor_employee_id IS NOT NULL;
ALTER TABLE hr.calendar_entry_change ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE hr.calendar_entry IS '全院行事曆的節日、活動與公告；刪除只標記，不移除';
COMMENT ON COLUMN hr.calendar_entry.kind IS 'holiday 節日（計入放假天數與工時）、event 活動、announcement 公告';
COMMENT ON COLUMN hr.calendar_entry.revision IS '每次修改加一，儲存時核對以免覆蓋他人的修改';
COMMENT ON TABLE hr.calendar_entry_change IS '全院行事曆的異動紀錄；直接在資料庫修改時沒有操作者';

-- Every insert and update stamps who and when from the transaction's actor, and every update raises the revision, so a
-- page holding an older copy cannot overwrite a newer one, even after a direct change in the database.
CREATE FUNCTION hr.calendar_entry_stamp()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor_id integer := nullif(current_setting('hr.calendar_actor', true), '')::integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    NEW.created_by_employee_id := actor_id;
    NEW.updated_by_employee_id := actor_id;
    NEW.deleted_at := NULL;
    NEW.deleted_by_employee_id := NULL;
    RETURN NEW;
  END IF;

  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'calendar entry % keeps its kind', OLD.entry_id;
  END IF;
  NEW.revision := OLD.revision + 1;
  NEW.created_at := OLD.created_at;
  NEW.created_by_employee_id := OLD.created_by_employee_id;
  NEW.updated_at := clock_timestamp();
  NEW.updated_by_employee_id := actor_id;
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    NEW.deleted_by_employee_id := actor_id;
  ELSIF NEW.deleted_at IS NULL THEN
    NEW.deleted_by_employee_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_calendar_entry_stamp
BEFORE INSERT OR UPDATE ON hr.calendar_entry
FOR EACH ROW EXECUTE FUNCTION hr.calendar_entry_stamp();

CREATE FUNCTION hr.calendar_entry_record_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor_id integer := nullif(current_setting('hr.calendar_actor', true), '')::integer;
  before_row jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  after_row jsonb := to_jsonb(NEW);
  changed jsonb := '[]'::jsonb;
  item record;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    INSERT INTO hr.calendar_entry_change(entry_id, action, actor_employee_id) VALUES (NEW.entry_id, 'deleted', actor_id);
    RETURN NULL;
  END IF;

  FOR item IN
    SELECT f.field, f.column_name
    FROM (VALUES (1, 'title', 'title'), (2, 'startDate', 'start_date'), (3, 'endDate', 'end_date'),
      (4, 'startTime', 'start_time'), (5, 'endTime', 'end_time'), (6, 'location', 'location'), (7, 'content', 'content')
    ) AS f(position, field, column_name)
    ORDER BY f.position
  LOOP
    IF TG_OP = 'INSERT' THEN
      CONTINUE WHEN after_row -> item.column_name = 'null'::jsonb;
      changed := changed || jsonb_build_array(jsonb_build_object('field', item.field, 'after', after_row -> item.column_name));
    ELSE
      CONTINUE WHEN before_row -> item.column_name IS NOT DISTINCT FROM after_row -> item.column_name;
      changed := changed || jsonb_build_array(jsonb_build_object('field', item.field,
        'before', before_row -> item.column_name, 'after', after_row -> item.column_name));
    END IF;
  END LOOP;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO hr.calendar_entry_change(entry_id, action, actor_employee_id, changes)
    VALUES (NEW.entry_id, 'created', actor_id, changed);
  ELSIF jsonb_array_length(changed) > 0 THEN
    INSERT INTO hr.calendar_entry_change(entry_id, action, actor_employee_id, changes)
    VALUES (NEW.entry_id, 'updated', actor_id, changed);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_calendar_entry_record_change
AFTER INSERT OR UPDATE ON hr.calendar_entry
FOR EACH ROW EXECUTE FUNCTION hr.calendar_entry_record_change();

INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant, sort_order)
VALUES ('hospital_calendar', '全院行事曆維護', '新增與編輯全院行事曆的節日、活動與公告',
  ARRAY['executive', 'department', 'admin'], true, 20);

-- A JSON string holding a calendar date (YYYY-MM-DD), or null.
CREATE FUNCTION hr.calendar_json_date(p_value jsonb)
RETURNS date LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'string' AND p_value #>> '{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND pg_input_is_valid(p_value #>> '{}', 'date') THEN (p_value #>> '{}')::date END
$$;

-- A JSON string without surrounding white space, including the ideographic space, or null.
CREATE FUNCTION hr.calendar_json_text(p_value jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'string' THEN regexp_replace(p_value #>> '{}', '^[\s　]+|[\s　]+$', '', 'g') END
$$;

-- One month for the page: today in Taipei, every holiday of the month's year (for the year's hours) and the events
-- and announcements that overlap the month. Revisions and the last change go only to people who may edit.
CREATE FUNCTION hr.calendar_month(p_month date, p_can_edit boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH bounds AS (
    SELECT p_month AS first_day, (p_month + interval '1 month' - interval '1 day')::date AS last_day,
      date_trunc('year', p_month)::date AS year_first,
      (date_trunc('year', p_month) + interval '1 year' - interval '1 day')::date AS year_last
  )
  SELECT jsonb_build_object(
    'month', to_char(p_month, 'YYYY-MM'),
    'today', (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date,
    'canEdit', p_can_edit,
    'holidays', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', c.entry_id, 'date', c.start_date, 'title', c.title)
          || CASE WHEN p_can_edit THEN jsonb_build_object('revision', c.revision, 'updatedAt', c.updated_at,
            'updatedBy', u.name) ELSE '{}'::jsonb END
        ORDER BY c.start_date)
      FROM hr.calendar_entry AS c
      LEFT JOIN hr.employee AS u ON u.employee_id = c.updated_by_employee_id
      WHERE c.kind = 'holiday' AND c.deleted_at IS NULL AND c.start_date BETWEEN b.year_first AND b.year_last
    ), '[]'::jsonb),
    'entries', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', c.entry_id, 'kind', c.kind, 'title', c.title,
            'startDate', c.start_date, 'endDate', c.end_date, 'startTime', to_char(c.start_time, 'HH24:MI'),
            'endTime', to_char(c.end_time, 'HH24:MI'), 'location', c.location, 'content', c.content)
          || CASE WHEN p_can_edit THEN jsonb_build_object('revision', c.revision, 'updatedAt', c.updated_at,
            'updatedBy', u.name) ELSE '{}'::jsonb END
        ORDER BY c.start_date, c.start_time NULLS FIRST, c.entry_id)
      FROM hr.calendar_entry AS c
      LEFT JOIN hr.employee AS u ON u.employee_id = c.updated_by_employee_id
      WHERE c.kind <> 'holiday' AND c.deleted_at IS NULL AND c.start_date <= b.last_day AND c.end_date >= b.first_day
    ), '[]'::jsonb))
  FROM bounds AS b
$$;

CREATE FUNCTION hr.calendar_overview(p_login bytea, p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF p_month IS NULL OR extract(day FROM p_month) <> 1 OR p_month NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-01' THEN
    RETURN jsonb_build_object('status', 400, 'error', '查詢的月份有誤。');
  END IF;
  RETURN hr.calendar_month(p_month, hr.access_feature_allowed(operator_id, 'hospital_calendar'));
END;
$$;

-- { action: "save", month, entry: { id, revision, kind: "holiday", title, startDate } },
-- { action: "delete", month, id, revision } or { action: "importHolidays", month, year, items: [{ date, title }] }.
-- Answers the month (YYYY-MM) the page shows, with { added, skipped } after an import. A holiday's day must be free:
-- two people adding one on the same day end with one holiday and one 409.
CREATE FUNCTION hr.calendar_change(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '3s' AS $$
DECLARE
  operator_id integer;
  request_action text;
  view_month date;
  entry jsonb;
  target_id bigint;
  expected_revision bigint;
  current_row hr.calendar_entry%ROWTYPE;
  v_title text;
  v_date date;
  import_year bigint;
  items jsonb;
  added integer := 0;
  inserted integer;
  taken text;
  generic constant jsonb := jsonb_build_object('status', 422, 'error', '無法辨識要儲存的內容，請重新載入。');
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'hospital_calendar') THEN
    RETURN jsonb_build_object('status', 403, 'error', '您沒有編輯全院行事曆的權限。');
  ELSIF jsonb_typeof(p_request) IS DISTINCT FROM 'object' OR jsonb_typeof(p_request->'month') IS DISTINCT FROM 'string'
    OR p_request->>'month' !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RETURN generic;
  END IF;
  request_action := p_request->>'action';
  view_month := (p_request->>'month' || '-01')::date;
  IF view_month NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-01'
    OR request_action IS NULL OR request_action NOT IN ('save', 'delete', 'importHolidays') THEN
    RETURN generic;
  END IF;

  IF request_action = 'delete' THEN
    target_id := hr.admin_json_integer(p_request->'id');
    expected_revision := hr.admin_json_integer(p_request->'revision');
    IF target_id IS NULL OR target_id <= 0 OR expected_revision IS NULL OR expected_revision <= 0 THEN
      RETURN generic;
    END IF;
    SELECT c.* INTO current_row FROM hr.calendar_entry AS c WHERE c.entry_id = target_id FOR UPDATE;
    IF NOT FOUND OR current_row.deleted_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到這筆事項，可能已被刪除，請重新載入。');
    ELSIF current_row.revision <> expected_revision THEN
      RETURN jsonb_build_object('status', 409, 'error', '這筆事項已被他人修改，請重新載入。');
    END IF;
    PERFORM set_config('hr.calendar_actor', operator_id::text, true);
    UPDATE hr.calendar_entry SET deleted_at = clock_timestamp() WHERE entry_id = target_id;
    PERFORM set_config('hr.calendar_actor', '', true);
    RETURN hr.calendar_month(view_month, true);
  END IF;

  IF request_action = 'importHolidays' THEN
    import_year := hr.admin_json_integer(p_request->'year');
    items := p_request->'items';
    -- Two steps, so the array functions only ever see an array.
    IF import_year IS NULL OR import_year NOT BETWEEN 2020 AND 2050 OR jsonb_typeof(items) IS DISTINCT FROM 'array' THEN
      RETURN jsonb_build_object('status', 422, 'error', '預填的節日資料有誤，請重新載入。');
    END IF;
    IF jsonb_array_length(items) NOT BETWEEN 1 AND 30
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(items) AS item
        WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
          OR hr.calendar_json_date(item->'date') IS NULL
          OR extract(year FROM hr.calendar_json_date(item->'date')) <> import_year
          OR coalesce(char_length(hr.calendar_json_text(item->'title')), 0) NOT BETWEEN 1 AND 20)
      OR (SELECT count(DISTINCT item->>'date') FROM jsonb_array_elements(items) AS item) <> jsonb_array_length(items) THEN
      RETURN jsonb_build_object('status', 422, 'error', '預填的節日資料有誤，請重新載入。');
    END IF;
    PERFORM set_config('hr.calendar_actor', operator_id::text, true);
    FOR entry IN SELECT item FROM jsonb_array_elements(items) AS item ORDER BY item->>'date' LOOP
      v_date := hr.calendar_json_date(entry->'date');
      INSERT INTO hr.calendar_entry(kind, title, start_date, end_date)
      VALUES ('holiday', hr.calendar_json_text(entry->'title'), v_date, v_date)
      ON CONFLICT (start_date) WHERE kind = 'holiday' AND deleted_at IS NULL DO NOTHING;
      GET DIAGNOSTICS inserted = ROW_COUNT;
      added := added + inserted;
    END LOOP;
    PERFORM set_config('hr.calendar_actor', '', true);
    RETURN hr.calendar_month(view_month, true)
      || jsonb_build_object('result', jsonb_build_object('added', added, 'skipped', jsonb_array_length(items) - added));
  END IF;

  entry := p_request->'entry';
  IF jsonb_typeof(entry) IS DISTINCT FROM 'object' OR jsonb_typeof(entry->'kind') IS DISTINCT FROM 'string' THEN
    RETURN generic;
  ELSIF entry->>'kind' IN ('event', 'announcement') THEN
    RETURN jsonb_build_object('status', 422, 'error', '目前只能編輯節日。');
  ELSIF entry->>'kind' <> 'holiday' THEN
    RETURN generic;
  END IF;
  IF coalesce(entry->'id', 'null'::jsonb) = 'null'::jsonb AND coalesce(entry->'revision', 'null'::jsonb) = 'null'::jsonb THEN
    target_id := NULL;
  ELSE
    target_id := hr.admin_json_integer(entry->'id');
    expected_revision := hr.admin_json_integer(entry->'revision');
    IF target_id IS NULL OR target_id <= 0 OR expected_revision IS NULL OR expected_revision <= 0 THEN
      RETURN generic;
    END IF;
  END IF;

  v_title := hr.calendar_json_text(entry->'title');
  v_date := hr.calendar_json_date(entry->'startDate');
  IF coalesce(char_length(v_title), 0) NOT BETWEEN 1 AND 20 THEN
    RETURN jsonb_build_object('status', 422, 'field', 'title', 'error', '請填寫節日名稱，最多 20 字。');
  ELSIF v_date IS NULL THEN
    RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '請選擇日期。');
  ELSIF v_date NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-31' THEN
    RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '日期須在 2020 至 2050 年之間。');
  END IF;

  IF target_id IS NOT NULL THEN
    SELECT c.* INTO current_row FROM hr.calendar_entry AS c WHERE c.entry_id = target_id FOR UPDATE;
    IF NOT FOUND OR current_row.deleted_at IS NOT NULL OR current_row.kind <> 'holiday' THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到這筆事項，可能已被刪除，請重新載入。');
    ELSIF current_row.revision <> expected_revision THEN
      RETURN jsonb_build_object('status', 409, 'error', '這筆事項已被他人修改，請重新載入。');
    END IF;
  END IF;

  BEGIN
    PERFORM set_config('hr.calendar_actor', operator_id::text, true);
    IF target_id IS NULL THEN
      INSERT INTO hr.calendar_entry(kind, title, start_date, end_date) VALUES ('holiday', v_title, v_date, v_date);
    ELSE
      UPDATE hr.calendar_entry SET title = v_title, start_date = v_date, end_date = v_date
      WHERE entry_id = target_id AND (title, start_date) IS DISTINCT FROM (v_title, v_date);
    END IF;
    PERFORM set_config('hr.calendar_actor', '', true);
  EXCEPTION WHEN unique_violation THEN
    SELECT c.title INTO taken FROM hr.calendar_entry AS c
    WHERE c.kind = 'holiday' AND c.deleted_at IS NULL AND c.start_date = v_date;
    RETURN jsonb_build_object('status', 409, 'field', 'startDate',
      'error', '這天已有節日「' || coalesce(taken, '其他節日') || '」。');
  END;
  RETURN hr.calendar_month(view_month, true);
END;
$$;

REVOKE ALL ON TABLE hr.calendar_entry, hr.calendar_entry_change FROM PUBLIC;
REVOKE ALL ON SEQUENCE hr.calendar_entry_entry_id_seq, hr.calendar_entry_change_change_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.calendar_entry_stamp(), hr.calendar_entry_record_change(), hr.calendar_json_date(jsonb),
  hr.calendar_json_text(jsonb), hr.calendar_month(date, boolean), hr.calendar_overview(bytea, date),
  hr.calendar_change(bytea, jsonb)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE hr.calendar_entry, hr.calendar_entry_change FROM %I', principal);
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.calendar_entry_entry_id_seq, hr.calendar_entry_change_change_id_seq '
      'FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.calendar_entry_stamp(), hr.calendar_entry_record_change(), '
      'hr.calendar_json_date(jsonb), hr.calendar_json_text(jsonb), hr.calendar_month(date, boolean), '
      'hr.calendar_overview(bytea, date), hr.calendar_change(bytea, jsonb) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.calendar_overview(bytea, date), hr.calendar_change(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
