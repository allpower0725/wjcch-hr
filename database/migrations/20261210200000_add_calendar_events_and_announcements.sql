SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Step two of the hospital calendar: events and announcements. The one checked entry point now takes them with the same
-- rights, revisions and history as holidays, and the home page reads the announcements that run today. No table,
-- column, index, constraint or trigger changes, and no rows are written. CREATE OR REPLACE keeps the entry point's
-- owner and grants; they are set again below all the same.

-- { action: "save", month, entry }, { action: "delete", month, id, revision } or
-- { action: "importHolidays", month, year, items: [{ date, title }] }. The entry is one of
--   { id, revision, kind: "holiday", title, startDate },
--   { id, revision, kind: "event", title, startDate, endDate, startTime, endTime, location, content } or
--   { id, revision, kind: "announcement", title, startDate, endDate, content };
-- id and revision are null for a new entry, and an entry keeps its kind. Times are HH:MM on the 10-minute grid, both
-- or neither (all day). Answers the month (YYYY-MM) the page shows, with { added, skipped } after an import. A
-- holiday's day must be free: two people adding one on the same day end with one holiday and one 409.
CREATE OR REPLACE FUNCTION hr.calendar_change(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '3s' AS $$
DECLARE
  operator_id integer;
  request_action text;
  view_month date;
  entry jsonb;
  target_id bigint;
  expected_revision bigint;
  current_row hr.calendar_entry%ROWTYPE;
  entry_kind text;
  v_title text;
  v_date date;
  v_end date;
  v_start_time time;
  v_end_time time;
  v_location text;
  v_content text;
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
  IF jsonb_typeof(entry) IS DISTINCT FROM 'object' OR jsonb_typeof(entry->'kind') IS DISTINCT FROM 'string'
    OR entry->>'kind' NOT IN ('holiday', 'event', 'announcement') THEN
    RETURN generic;
  END IF;
  entry_kind := entry->>'kind';
  -- Fields an announcement does not have, or a place or description that is not text, mean the page sent something else.
  IF entry_kind = 'announcement' AND (coalesce(entry->'location', 'null'::jsonb) <> 'null'::jsonb
      OR coalesce(entry->'startTime', 'null'::jsonb) <> 'null'::jsonb OR coalesce(entry->'endTime', 'null'::jsonb) <> 'null'::jsonb)
    OR entry_kind <> 'holiday' AND (jsonb_typeof(coalesce(entry->'location', 'null'::jsonb)) NOT IN ('string', 'null')
      OR jsonb_typeof(coalesce(entry->'content', 'null'::jsonb)) NOT IN ('string', 'null')) THEN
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
  IF entry_kind = 'holiday' THEN
    IF coalesce(char_length(v_title), 0) NOT BETWEEN 1 AND 20 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'title', 'error', '請填寫節日名稱，最多 20 字。');
    ELSIF v_date IS NULL THEN
      RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '請選擇日期。');
    ELSIF v_date NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-31' THEN
      RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '日期須在 2020 至 2050 年之間。');
    END IF;
    v_end := v_date;
  ELSE
    v_end := hr.calendar_json_date(entry->'endDate');
    IF coalesce(char_length(v_title), 0) NOT BETWEEN 1 AND 40 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'title', 'error',
        CASE entry_kind WHEN 'event' THEN '請填寫活動名稱，最多 40 字。' ELSE '請填寫公告標題，最多 40 字。' END);
    ELSIF v_date IS NULL THEN
      RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '請選擇開始日期。');
    ELSIF v_date NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-31' THEN
      RETURN jsonb_build_object('status', 422, 'field', 'startDate', 'error', '日期須在 2020 至 2050 年之間。');
    ELSIF v_end IS NULL THEN
      RETURN jsonb_build_object('status', 422, 'field', 'endDate', 'error', '請選擇結束日期。');
    ELSIF v_end NOT BETWEEN DATE '2020-01-01' AND DATE '2050-12-31' THEN
      RETURN jsonb_build_object('status', 422, 'field', 'endDate', 'error', '日期須在 2020 至 2050 年之間。');
    ELSIF v_end < v_date THEN
      RETURN jsonb_build_object('status', 422, 'field', 'endDate', 'error', '結束日期不能早於開始日期。');
    ELSIF v_end - v_date > 365 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'endDate', 'error', '期間最長 366 天。');
    END IF;
    v_content := nullif(hr.calendar_json_text(entry->'content'), '');
  END IF;

  IF entry_kind = 'event' THEN
    IF coalesce(entry->'startTime', 'null'::jsonb) <> 'null'::jsonb OR coalesce(entry->'endTime', 'null'::jsonb) <> 'null'::jsonb THEN
      v_start_time := CASE WHEN jsonb_typeof(entry->'startTime') = 'string'
        AND entry->>'startTime' ~ '^([01][0-9]|2[0-3]):[0-5]0$' THEN (entry->>'startTime')::time END;
      v_end_time := CASE WHEN jsonb_typeof(entry->'endTime') = 'string'
        AND entry->>'endTime' ~ '^([01][0-9]|2[0-3]):[0-5]0$' THEN (entry->>'endTime')::time END;
      IF v_start_time IS NULL THEN
        RETURN jsonb_build_object('status', 422, 'field', 'startTime', 'error', '請選擇開始時間。');
      ELSIF v_end_time IS NULL THEN
        RETURN jsonb_build_object('status', 422, 'field', 'endTime', 'error', '請選擇結束時間。');
      ELSIF v_date = v_end AND v_end_time <= v_start_time THEN
        RETURN jsonb_build_object('status', 422, 'field', 'endTime', 'error', '結束時間須晚於開始時間。');
      END IF;
    END IF;
    v_location := nullif(hr.calendar_json_text(entry->'location'), '');
    IF char_length(v_location) > 40 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'location', 'error', '地點最多 40 字。');
    ELSIF char_length(v_content) > 1000 THEN
      RETURN jsonb_build_object('status', 422, 'field', 'content', 'error', '說明最多 1000 字。');
    END IF;
  ELSIF entry_kind = 'announcement' AND coalesce(char_length(v_content), 0) NOT BETWEEN 1 AND 1000 THEN
    RETURN jsonb_build_object('status', 422, 'field', 'content', 'error', '請填寫公告內容，最多 1000 字。');
  END IF;

  IF target_id IS NOT NULL THEN
    SELECT c.* INTO current_row FROM hr.calendar_entry AS c WHERE c.entry_id = target_id FOR UPDATE;
    IF NOT FOUND OR current_row.deleted_at IS NOT NULL OR current_row.kind <> entry_kind THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到這筆事項，可能已被刪除，請重新載入。');
    ELSIF current_row.revision <> expected_revision THEN
      RETURN jsonb_build_object('status', 409, 'error', '這筆事項已被他人修改，請重新載入。');
    END IF;
  END IF;

  BEGIN
    PERFORM set_config('hr.calendar_actor', operator_id::text, true);
    IF target_id IS NULL THEN
      INSERT INTO hr.calendar_entry(kind, title, start_date, end_date, start_time, end_time, location, content)
      VALUES (entry_kind, v_title, v_date, v_end, v_start_time, v_end_time, v_location, v_content);
    ELSE
      UPDATE hr.calendar_entry SET title = v_title, start_date = v_date, end_date = v_end, start_time = v_start_time,
        end_time = v_end_time, location = v_location, content = v_content
      WHERE entry_id = target_id AND (title, start_date, end_date, start_time, end_time, location, content)
        IS DISTINCT FROM (v_title, v_date, v_end, v_start_time, v_end_time, v_location, v_content);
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

-- The announcements that run today in Taipei, newest first, for the home page of anyone signed in (on leave included).
CREATE FUNCTION hr.calendar_announcements(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN jsonb_build_object('today', today, 'announcements', coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', c.entry_id, 'title', c.title, 'startDate', c.start_date,
        'endDate', c.end_date, 'content', c.content) ORDER BY c.start_date DESC, c.entry_id DESC)
    FROM hr.calendar_entry AS c
    WHERE c.kind = 'announcement' AND c.deleted_at IS NULL AND c.start_date <= today AND c.end_date >= today
  ), '[]'::jsonb));
END;
$$;

REVOKE ALL ON FUNCTION hr.calendar_change(bytea, jsonb), hr.calendar_announcements(bytea) FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.calendar_change(bytea, jsonb), hr.calendar_announcements(bytea) FROM %I',
      principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.calendar_change(bytea, jsonb), hr.calendar_announcements(bytea) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
