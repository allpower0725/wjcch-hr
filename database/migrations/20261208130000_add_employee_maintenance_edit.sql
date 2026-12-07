SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Employee maintenance, editing: people who may use the "employee_maintenance" feature create employees and change
-- their records through one checked entry point. Every new employee and every changed field lands in a change history,
-- whoever made it: the entry point names the person in the transaction, a direct change in the database names nobody.
-- Only a system administrator changes an existing employee number or ID number, and nobody changes their own
-- employment status. No existing row is added, changed or removed.

CREATE TABLE hr.employee_change_event (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('created', 'updated')),
  actor_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  changes jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- An update names at least one field; CASE keeps the length test away from anything but an array.
  CONSTRAINT ck_employee_change_event_changes CHECK (CASE
    WHEN jsonb_typeof(changes) <> 'array' THEN false
    WHEN action = 'updated' THEN jsonb_array_length(changes) > 0
    ELSE true
  END)
);
CREATE INDEX ix_employee_change_event_employee ON hr.employee_change_event(employee_id, occurred_at DESC, event_id DESC);
CREATE INDEX ix_employee_change_event_actor ON hr.employee_change_event(actor_employee_id)
  WHERE actor_employee_id IS NOT NULL;
ALTER TABLE hr.employee_change_event ENABLE ROW LEVEL SECURITY;

-- Whether an ID number in its stored form passes the ministry's check digit. The first letter counts as its two-digit
-- code (A = 10 … Z = 33, I = 34, O = 35); a letter in second place, as on old resident permits, as that code's last digit.
CREATE FUNCTION hr.employee_national_id_valid(p_value text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN p_value IS NULL OR p_value !~ '^[A-Z][A-Z0-9][0-9]{8}$' THEN false ELSE (
    SELECT (parts.code / 10 + parts.code % 10 * 9 + parts.lead * 8
        + (SELECT sum(substr(p_value, i, 1)::integer * (10 - i)) FROM generate_series(3, 9) AS i)
        + substr(p_value, 10, 1)::integer) % 10 = 0
    FROM (SELECT strpos('ABCDEFGHJKLMNPQRSTUVXYWZIO', substr(p_value, 1, 1)) + 9 AS code,
        CASE WHEN substr(p_value, 2, 1) ~ '[0-9]' THEN substr(p_value, 2, 1)::integer
          ELSE (strpos('ABCDEFGHJKLMNPQRSTUVXYWZIO', substr(p_value, 2, 1)) + 9) % 10 END AS lead) AS parts
  ) END
$$;

-- What the history shows for one field's value: a unit by its path below the hospital, a job title, duty or employment
-- type by its name, anything else as stored. Names are read when the change happens, so later renames keep the history.
CREATE FUNCTION hr.employee_change_value(p_field text, p_value jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(CASE
    WHEN p_value IS NULL OR jsonb_typeof(p_value) = 'null' THEN NULL
    WHEN p_field = 'unit' THEN (
      WITH RECURSIVE lineage AS (
        SELECT d.parent_id, d.name, 0 AS up FROM hr.department AS d WHERE d.department_id = (p_value #>> '{}')::integer
        UNION ALL
        SELECT d.parent_id, d.name, l.up + 1 FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.parent_id
      )
      SELECT to_jsonb(coalesce(string_agg(l.name, '／' ORDER BY l.up DESC) FILTER (WHERE l.parent_id IS NOT NULL),
        string_agg(l.name, '／')))
      FROM lineage AS l
    )
    WHEN p_field = 'jobTitle' THEN
      (SELECT to_jsonb(t.name::text) FROM hr.job_title AS t WHERE t.job_title_id = (p_value #>> '{}')::integer)
    WHEN p_field = 'jobDuty' THEN
      (SELECT to_jsonb(t.name::text) FROM hr.job_duty AS t WHERE t.job_duty_id = (p_value #>> '{}')::integer)
    WHEN p_field = 'employmentType' THEN
      (SELECT to_jsonb(t.name::text) FROM hr.employment_type AS t WHERE t.employment_type_id = (p_value #>> '{}')::integer)
    ELSE p_value
  END, 'null'::jsonb)
$$;

-- Records a new employee, and an update that changes any business field, in the field order of the record. The ID
-- number and birth date are named without their values. The actor is whoever employee_maintenance_save named for the
-- transaction; any other change has none.
CREATE FUNCTION hr.employee_record_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor_id integer := nullif(current_setting('hr.employee_actor', true), '')::integer;
  before_row jsonb;
  after_row jsonb;
  changed jsonb := '[]'::jsonb;
  item record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO hr.employee_change_event(employee_id, action, actor_employee_id)
    VALUES (NEW.employee_id, 'created', actor_id);
    RETURN NULL;
  END IF;

  before_row := to_jsonb(OLD);
  after_row := to_jsonb(NEW);
  FOR item IN
    SELECT f.field, f.column_name, f.masked
    FROM (VALUES
      (1, 'employeeNo', 'employee_no', false), (2, 'name', 'name', false), (3, 'gender', 'gender', false),
      (4, 'birthDate', 'birth_date', true), (5, 'nationalId', 'national_id', true),
      (6, 'unit', 'department_id', false), (7, 'jobDuty', 'job_duty_id', false), (8, 'jobTitle', 'job_title_id', false),
      (9, 'employmentType', 'employment_type_id', false), (10, 'employment', 'employment_status', false),
      (11, 'hireDate', 'hire_date', false), (12, 'resignDate', 'resign_date', false),
      (13, 'mobilePhone', 'mobile_phone', false), (14, 'phoneArea', 'phone_area', false),
      (15, 'phoneNumber', 'phone_number', false), (16, 'phoneExt', 'phone_ext', false), (17, 'email', 'email', false),
      (18, 'addressCity', 'address_city', false), (19, 'addressDistrict', 'address_district', false),
      (20, 'addressDetail', 'address_detail', false), (21, 'attendanceRequired', 'attendance_required', false),
      (22, 'attendanceExceptionReason', 'attendance_exception_reason', false), (23, 'zkUserId', 'zk_user_id', false),
      (24, 'note', 'note', false)
    ) AS f(position, field, column_name, masked)
    ORDER BY f.position
  LOOP
    CONTINUE WHEN before_row -> item.column_name IS NOT DISTINCT FROM after_row -> item.column_name;
    changed := changed || jsonb_build_array(CASE WHEN item.masked THEN jsonb_build_object('field', item.field)
      ELSE jsonb_build_object('field', item.field,
        'before', hr.employee_change_value(item.field, before_row -> item.column_name),
        'after', hr.employee_change_value(item.field, after_row -> item.column_name)) END);
  END LOOP;

  IF jsonb_array_length(changed) > 0 THEN
    INSERT INTO hr.employee_change_event(employee_id, action, actor_employee_id, changes)
    VALUES (NEW.employee_id, 'updated', actor_id, changed);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_employee_record_change
AFTER INSERT OR UPDATE ON hr.employee
FOR EACH ROW EXECUTE FUNCTION hr.employee_record_change();

-- The list as in 20261208110000, plus whether the viewer may change identity fields and the choices for the form:
-- active units in tree order below active parents, and active job titles, duties and employment types.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_overview(p_operator integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE tree AS (
    SELECT d.department_id, 0 AS depth, ARRAY[d.sort_order::integer, d.department_id] AS path_order,
      ARRAY[d.department_id] AS lineage
    FROM hr.department AS d WHERE d.parent_id IS NULL
    UNION ALL
    SELECT d.department_id, t.depth + 1, t.path_order || ARRAY[d.sort_order::integer, d.department_id],
      t.lineage || d.department_id
    FROM hr.department AS d JOIN tree AS t ON d.parent_id = t.department_id
  ), used AS (
    SELECT DISTINCT unnest(t.lineage) AS department_id
    FROM tree AS t
    WHERE EXISTS (SELECT 1 FROM hr.employee AS e WHERE e.department_id = t.department_id)
  ), live AS (
    SELECT d.department_id, d.name, d.parent_id, 0 AS depth, ARRAY[d.sort_order::integer, d.department_id] AS path_order
    FROM hr.department AS d WHERE d.parent_id IS NULL AND d.is_active
    UNION ALL
    SELECT d.department_id, d.name, d.parent_id, l.depth + 1, l.path_order || ARRAY[d.sort_order::integer, d.department_id]
    FROM hr.department AS d JOIN live AS l ON d.parent_id = l.department_id
    WHERE d.is_active
  )
  SELECT jsonb_build_object(
    'viewerId', p_operator,
    'canEditIdentity', hr.has_system_admin_grant(p_operator),
    'units', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.department_id, 'name', d.name, 'parentId', d.parent_id,
          'depth', t.depth) ORDER BY t.path_order)
      FROM used AS u JOIN tree AS t USING (department_id) JOIN hr.department AS d USING (department_id)
    ), '[]'::jsonb),
    'employees', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
          'unitId', e.department_id, 'unit', d.name, 'jobTitle', jt.name, 'jobDuty', jd.name,
          'employmentType', et.name, 'employment', e.employment_status,
          'hireDate', e.hire_date, 'resignDate', e.resign_date,
          'hasNationalId', e.national_id IS NOT NULL, 'hasBirthDate', e.birth_date IS NOT NULL,
          'avatarUrl', b.picture_url
        ) ORDER BY e.employee_no)
      FROM hr.employee AS e
      LEFT JOIN hr.department AS d ON d.department_id = e.department_id
      LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
      LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
      LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
      LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
    ), '[]'::jsonb),
    'options', jsonb_build_object(
      'units', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', l.department_id, 'name', l.name, 'parentId', l.parent_id,
            'depth', l.depth) ORDER BY l.path_order)
        FROM live AS l
      ), '[]'::jsonb),
      'jobTitles', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', o.job_title_id, 'name', o.name) ORDER BY o.sort_order, o.name, o.job_title_id)
        FROM hr.job_title AS o WHERE o.is_active
      ), '[]'::jsonb),
      'jobDuties', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', o.job_duty_id, 'name', o.name) ORDER BY o.sort_order, o.name, o.job_duty_id)
        FROM hr.job_duty AS o WHERE o.is_active
      ), '[]'::jsonb),
      'employmentTypes', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', o.employment_type_id, 'name', o.name)
          ORDER BY o.sort_order, o.name, o.employment_type_id)
        FROM hr.employment_type AS o WHERE o.is_active
      ), '[]'::jsonb)
    )
  )
$$;

-- One employee's whole record as in 20261208120000, plus the ids behind the job title, duty and employment type for the
-- form, and the latest 50 history entries with the total. A unit path leaves out the hospital unless the unit is the
-- hospital itself.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_record(p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE origin AS (
    SELECT e.department_id FROM hr.employee AS e WHERE e.employee_id = p_employee
    UNION
    SELECT m.department_id FROM hr.department_manager AS m WHERE m.employee_id = p_employee AND m.end_date IS NULL
  ), lineage AS (
    SELECT o.department_id AS origin_id, d.parent_id, d.name, 0 AS up
    FROM origin AS o JOIN hr.department AS d ON d.department_id = o.department_id
    UNION ALL
    SELECT l.origin_id, d.parent_id, d.name, l.up + 1
    FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.parent_id
  ), paths AS (
    SELECT l.origin_id,
      coalesce(string_agg(l.name, '／' ORDER BY l.up DESC) FILTER (WHERE l.parent_id IS NOT NULL),
        string_agg(l.name, '／')) AS path
    FROM lineage AS l GROUP BY l.origin_id
  )
  SELECT jsonb_build_object(
    'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'gender', e.gender,
    'birthDate', e.birth_date, 'nationalId', e.national_id,
    'unitId', e.department_id,
    'unitPath', (SELECT p.path FROM paths AS p WHERE p.origin_id = e.department_id),
    'jobTitleId', e.job_title_id, 'jobDutyId', e.job_duty_id, 'employmentTypeId', e.employment_type_id,
    'jobTitle', jt.name, 'jobDuty', jd.name, 'employmentType', et.name, 'employment', e.employment_status,
    'hireDate', e.hire_date, 'resignDate', e.resign_date,
    'mobilePhone', e.mobile_phone, 'phoneArea', e.phone_area, 'phoneNumber', e.phone_number, 'phoneExt', e.phone_ext,
    'email', e.email, 'addressCity', e.address_city, 'addressDistrict', e.address_district,
    'addressDetail', e.address_detail,
    'attendanceRequired', e.attendance_required, 'attendanceExceptionReason', e.attendance_exception_reason,
    'note', e.note, 'avatarUrl', b.picture_url, 'lineBoundAt', b.bound_at,
    'createdAt', e.created_at, 'updatedAt', e.updated_at,
    'managerRoles', coalesce((
      SELECT jsonb_agg(jsonb_build_object('unitId', m.department_id, 'unitPath', p.path, 'role', m.role)
        ORDER BY p.path, m.department_id)
      FROM hr.department_manager AS m JOIN paths AS p ON p.origin_id = m.department_id
      WHERE m.employee_id = e.employee_id AND m.end_date IS NULL
    ), '[]'::jsonb),
    'education', coalesce((
      SELECT jsonb_agg(jsonb_build_object('school', ed.school_name, 'major', ed.major_name, 'highest', ed.is_highest)
        ORDER BY ed.is_highest DESC, ed.school_name, ed.major_name NULLS FIRST, ed.employee_education_id)
      FROM hr.employee_education AS ed WHERE ed.employee_id = e.employee_id
    ), '[]'::jsonb),
    'licenses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('name', l.license_name, 'certificateNo', l.certificate_no,
          'validFrom', l.valid_from, 'validTo', l.valid_to, 'noExpiry', l.has_no_expiry, 'status', l.validity_status)
        ORDER BY l.license_name, l.valid_from NULLS FIRST, l.employee_license_id)
      FROM hr.v_employee_license AS l WHERE l.employee_id = e.employee_id
    ), '[]'::jsonb),
    'punchAccounts', coalesce((
      SELECT jsonb_agg(jsonb_build_object('device', pd.name, 'deviceUserNo', dm.device_user_no, 'active', pd.is_active)
        ORDER BY pd.punch_device_id, dm.device_user_no)
      FROM hr.employee_device_mapping AS dm JOIN hr.punch_device AS pd ON pd.punch_device_id = dm.punch_device_id
      WHERE dm.employee_id = e.employee_id
    ), '[]'::jsonb),
    'zkUserId', e.zk_user_id,
    'history', coalesce((
      SELECT jsonb_agg(jsonb_build_object('at', h.occurred_at, 'action', h.action,
          'actor', CASE WHEN a.employee_id IS NOT NULL THEN
            jsonb_build_object('employeeId', a.employee_id, 'employeeNo', a.employee_no, 'name', a.name) END,
          'changes', h.changes) ORDER BY h.occurred_at DESC, h.event_id DESC)
      FROM (
        SELECT c.event_id, c.occurred_at, c.action, c.actor_employee_id, c.changes
        FROM hr.employee_change_event AS c WHERE c.employee_id = e.employee_id
        ORDER BY c.occurred_at DESC, c.event_id DESC LIMIT 50
      ) AS h
      LEFT JOIN hr.employee AS a ON a.employee_id = h.actor_employee_id
    ), '[]'::jsonb),
    'historyTotal', (SELECT count(*) FROM hr.employee_change_event AS c WHERE c.employee_id = e.employee_id)
  )
  FROM hr.employee AS e
  LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
  LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
  LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
  LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
  WHERE e.employee_id = p_employee
$$;

-- Creates an employee ({ employeeId: null }) or saves one read at updatedAt, then returns the record. Text is trimmed,
-- empty text is no value; identity numbers, phones and the e-mail address are read in their plain (NFKC) form. Checks run
-- in this order: the shape of the request, the employee and its version, who may change what, each field in the order of
-- the form, then values other employees already hold. A save that changes nothing writes nothing.
CREATE FUNCTION hr.employee_maintenance_save(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  malformed constant jsonb := jsonb_build_object('status', 400, 'error', '員工資料的格式有誤，請重新載入後再試。');
  spaces constant text := E' \t\r\n　';
  today constant date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  operator_id integer;
  target_id integer;
  creating boolean;
  stored hr.employee%ROWTYPE;
  input jsonb := p_request -> 'employee';
  read_at timestamptz;
  option_active boolean;
  failed text;
  v_no text; v_name text; v_gender text; v_birth date; v_national text;
  v_unit integer; v_duty integer; v_title integer; v_kind integer; v_status text; v_hire date; v_resign date;
  v_mobile text; v_area text; v_phone text; v_ext text; v_email text;
  v_city text; v_district text; v_detail text; v_required boolean; v_reason text; v_note text;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'employee_maintenance') THEN
    RETURN jsonb_build_object('status', 403, 'error', '沒有使用「員工資料維護」的權限。');
  END IF;

  IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' OR jsonb_typeof(input) IS DISTINCT FROM 'object'
    OR NOT p_request ?& ARRAY['employeeId', 'updatedAt']
    OR jsonb_typeof(p_request -> 'employeeId') NOT IN ('number', 'null')
    OR (jsonb_typeof(p_request -> 'employeeId') = 'number' AND p_request ->> 'employeeId' !~ '^[1-9][0-9]{0,8}$')
    OR jsonb_typeof(p_request -> 'updatedAt') NOT IN ('string', 'null')
    OR jsonb_typeof(input -> 'attendanceRequired') IS DISTINCT FROM 'boolean'
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['employeeNo', 'name', 'gender', 'birthDate', 'nationalId', 'employment', 'hireDate',
          'resignDate', 'mobilePhone', 'phoneArea', 'phoneNumber', 'phoneExt', 'email', 'addressCity',
          'addressDistrict', 'addressDetail', 'attendanceExceptionReason', 'note']) AS k(key)
      WHERE jsonb_typeof(input -> k.key) IS NULL OR jsonb_typeof(input -> k.key) NOT IN ('string', 'null'))
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['unitId', 'jobTitleId', 'jobDutyId', 'employmentTypeId']) AS k(key)
      WHERE jsonb_typeof(input -> k.key) IS NULL OR jsonb_typeof(input -> k.key) NOT IN ('number', 'null')
        OR (jsonb_typeof(input -> k.key) = 'number' AND input ->> k.key !~ '^[1-9][0-9]{0,8}$'))
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['birthDate', 'hireDate', 'resignDate']) AS k(key)
      WHERE input ->> k.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  THEN
    RETURN malformed;
  END IF;

  target_id := (p_request ->> 'employeeId')::integer;
  creating := target_id IS NULL;
  v_gender := nullif(btrim(input ->> 'gender', spaces), '');
  v_status := nullif(btrim(input ->> 'employment', spaces), '');
  IF (NOT creating AND p_request ->> 'updatedAt' IS NULL) OR v_gender NOT IN ('M', 'F')
    OR v_status NOT IN ('active', 'on_leave', 'resigned') THEN
    RETURN malformed;
  END IF;
  BEGIN
    v_birth := (input ->> 'birthDate')::date;
    v_hire := (input ->> 'hireDate')::date;
    v_resign := (input ->> 'resignDate')::date;
    IF NOT creating THEN
      read_at := (p_request ->> 'updatedAt')::timestamptz;
    END IF;
  EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format OR invalid_text_representation THEN
    RETURN malformed;
  END;

  v_no := nullif(upper(regexp_replace(normalize(coalesce(input ->> 'employeeNo', ''), NFKC), '\s', '', 'g')), '');
  v_name := nullif(btrim(input ->> 'name', spaces), '');
  v_national := nullif(upper(regexp_replace(normalize(coalesce(input ->> 'nationalId', ''), NFKC), '\s', '', 'g')), '');
  v_unit := (input ->> 'unitId')::integer;
  v_duty := (input ->> 'jobDutyId')::integer;
  v_title := (input ->> 'jobTitleId')::integer;
  v_kind := (input ->> 'employmentTypeId')::integer;
  v_resign := CASE WHEN v_status = 'resigned' THEN v_resign END;
  v_mobile := nullif(regexp_replace(normalize(coalesce(input ->> 'mobilePhone', ''), NFKC), '[\s-]', '', 'g'), '');
  v_area := nullif(regexp_replace(normalize(coalesce(input ->> 'phoneArea', ''), NFKC), '[\s-]', '', 'g'), '');
  v_phone := nullif(regexp_replace(normalize(coalesce(input ->> 'phoneNumber', ''), NFKC), '[\s-]', '', 'g'), '');
  v_ext := nullif(regexp_replace(normalize(coalesce(input ->> 'phoneExt', ''), NFKC), '[\s-]', '', 'g'), '');
  v_email := nullif(lower(btrim(normalize(coalesce(input ->> 'email', ''), NFKC), spaces)), '');
  v_city := nullif(btrim(input ->> 'addressCity', spaces), '');
  v_district := nullif(btrim(input ->> 'addressDistrict', spaces), '');
  v_detail := nullif(btrim(input ->> 'addressDetail', spaces), '');
  v_required := (input ->> 'attendanceRequired')::boolean;
  v_reason := CASE WHEN NOT v_required THEN nullif(btrim(input ->> 'attendanceExceptionReason', spaces), '') END;
  v_note := nullif(btrim(input ->> 'note', spaces), '');

  IF NOT creating THEN
    SELECT * INTO stored FROM hr.employee AS e WHERE e.employee_id = target_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
    ELSIF stored.updated_at IS DISTINCT FROM read_at THEN
      RETURN jsonb_build_object('status', 409, 'error', '這位員工的資料已被其他人更新，請重新開啟後再修改。');
    END IF;
    IF NOT hr.has_system_admin_grant(operator_id) THEN
      IF v_no IS DISTINCT FROM stored.employee_no THEN
        RETURN jsonb_build_object('status', 403, 'error', '只有系統管理者可以修改員工編號。', 'field', 'employeeNo');
      ELSIF v_national IS DISTINCT FROM stored.national_id THEN
        RETURN jsonb_build_object('status', 403, 'error', '只有系統管理者可以修改身分證號。', 'field', 'nationalId');
      END IF;
    END IF;
    IF target_id = operator_id AND v_status IS DISTINCT FROM stored.employment_status THEN
      RETURN jsonb_build_object('status', 403, 'error', '不能變更自己的人事狀態。', 'field', 'employment');
    END IF;
  END IF;

  IF creating OR v_no IS DISTINCT FROM stored.employee_no THEN
    IF v_no IS NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入員工編號。', 'field', 'employeeNo');
    ELSIF v_no !~ '^[A-Z][0-9]{3,9}$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '員工編號須為 1 個英文大寫字母加 3–9 位數字。', 'field', 'employeeNo');
    END IF;
  END IF;
  IF v_name IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請輸入姓名。', 'field', 'name');
  ELSIF char_length(v_name) > 50 THEN
    RETURN jsonb_build_object('status', 400, 'error', '姓名最多 50 字。', 'field', 'name');
  END IF;
  IF v_birth NOT BETWEEN DATE '1900-01-01' AND today THEN
    RETURN jsonb_build_object('status', 400, 'error', '請輸入 1900 年以後、不晚於今天的出生日期。', 'field', 'birthDate');
  END IF;
  IF creating OR v_national IS DISTINCT FROM stored.national_id THEN
    IF v_national IS NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入身分證號。', 'field', 'nationalId');
    ELSIF NOT hr.employee_national_id_valid(v_national) THEN
      RETURN jsonb_build_object('status', 400, 'error', '身分證號格式或檢查碼不正確，請核對證件。', 'field', 'nationalId');
    END IF;
  END IF;

  -- A unit, duty, title or employment type must still be in use when it is chosen; keeping the current one is fine.
  IF v_unit IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇單位。', 'field', 'unitId');
  ELSIF creating OR v_unit IS DISTINCT FROM stored.department_id THEN
    SELECT o.is_active INTO option_active FROM hr.department AS o WHERE o.department_id = v_unit;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇單位。', 'field', 'unitId');
    ELSIF NOT option_active THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個單位已停用，請改選其他單位。', 'field', 'unitId');
    END IF;
  END IF;
  IF v_duty IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇職務。', 'field', 'jobDutyId');
  ELSIF creating OR v_duty IS DISTINCT FROM stored.job_duty_id THEN
    SELECT o.is_active INTO option_active FROM hr.job_duty AS o WHERE o.job_duty_id = v_duty;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇職務。', 'field', 'jobDutyId');
    ELSIF NOT option_active THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個職務已停用，請改選其他職務。', 'field', 'jobDutyId');
    END IF;
  END IF;
  IF v_title IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇職稱。', 'field', 'jobTitleId');
  ELSIF creating OR v_title IS DISTINCT FROM stored.job_title_id THEN
    SELECT o.is_active INTO option_active FROM hr.job_title AS o WHERE o.job_title_id = v_title;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇職稱。', 'field', 'jobTitleId');
    ELSIF NOT option_active THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個職稱已停用，請改選其他職稱。', 'field', 'jobTitleId');
    END IF;
  END IF;
  IF v_kind IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇聘用類別。', 'field', 'employmentTypeId');
  ELSIF creating OR v_kind IS DISTINCT FROM stored.employment_type_id THEN
    SELECT o.is_active INTO option_active FROM hr.employment_type AS o WHERE o.employment_type_id = v_kind;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇聘用類別。', 'field', 'employmentTypeId');
    ELSIF NOT option_active THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個聘用類別已停用，請改選其他聘用類別。', 'field', 'employmentTypeId');
    END IF;
  END IF;

  IF v_status IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇人事狀態。', 'field', 'employment');
  END IF;
  IF v_hire < DATE '1900-01-01' THEN
    RETURN jsonb_build_object('status', 400, 'error', '請輸入 1900 年以後的到職日。', 'field', 'hireDate');
  END IF;
  IF v_status = 'resigned' AND v_resign IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '離職時請填寫離職日。', 'field', 'resignDate');
  ELSIF v_resign < v_hire THEN
    RETURN jsonb_build_object('status', 400, 'error', '離職日不能早於到職日。', 'field', 'resignDate');
  END IF;
  IF v_mobile !~ '^09[0-9]{8}$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '手機須為 09 開頭的 10 位數字。', 'field', 'mobilePhone');
  END IF;
  IF v_area !~ '^0[0-9]{1,3}$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '區碼須為 0 開頭的 2–4 位數字。', 'field', 'phoneArea');
  END IF;
  IF v_phone IS NULL AND v_area IS NOT NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請輸入電話號碼。', 'field', 'phoneNumber');
  ELSIF v_phone !~ '^[0-9]{5,8}$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '電話須為 5–8 位數字。', 'field', 'phoneNumber');
  END IF;
  IF v_ext !~ '^[0-9]{1,6}$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '分機須為 1–6 位數字。', 'field', 'phoneExt');
  END IF;
  IF char_length(v_email) > 100 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RETURN jsonb_build_object('status', 400, 'error', '請輸入正確的電子郵件。', 'field', 'email');
  END IF;
  IF char_length(v_city) > 30 THEN
    RETURN jsonb_build_object('status', 400, 'error', '縣市最多 30 字。', 'field', 'addressCity');
  ELSIF char_length(v_district) > 30 THEN
    RETURN jsonb_build_object('status', 400, 'error', '鄉鎮市區最多 30 字。', 'field', 'addressDistrict');
  ELSIF char_length(v_detail) > 200 THEN
    RETURN jsonb_build_object('status', 400, 'error', '地址最多 200 字。', 'field', 'addressDetail');
  END IF;
  IF NOT v_required AND v_reason IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '不需打卡時請填寫原因。', 'field', 'attendanceExceptionReason');
  ELSIF char_length(v_reason) > 100 THEN
    RETURN jsonb_build_object('status', 400, 'error', '原因最多 100 字。', 'field', 'attendanceExceptionReason');
  END IF;
  IF char_length(v_note) > 1000 THEN
    RETURN jsonb_build_object('status', 400, 'error', '備註最多 1000 字。', 'field', 'note');
  END IF;

  IF EXISTS (SELECT 1 FROM hr.employee AS e WHERE e.employee_no = v_no AND e.employee_id IS DISTINCT FROM target_id) THEN
    RETURN jsonb_build_object('status', 409, 'error', '這個員工編號已有其他員工使用。', 'field', 'employeeNo');
  ELSIF v_national IS NOT NULL AND EXISTS (
    SELECT 1 FROM hr.employee AS e WHERE e.national_id = v_national AND e.employee_id IS DISTINCT FROM target_id) THEN
    RETURN jsonb_build_object('status', 409, 'error', '這個身分證號已登錄在其他員工。', 'field', 'nationalId');
  ELSIF v_email IS NOT NULL AND EXISTS (
    SELECT 1 FROM hr.employee AS e WHERE lower(e.email) = v_email AND e.employee_id IS DISTINCT FROM target_id) THEN
    RETURN jsonb_build_object('status', 409, 'error', '這個電子郵件已有其他員工使用。', 'field', 'email');
  END IF;

  -- The history trigger reads the actor from the transaction; it is set only around this one write.
  BEGIN
    PERFORM set_config('hr.employee_actor', operator_id::text, true);
    IF creating THEN
      INSERT INTO hr.employee(employee_no, name, gender, birth_date, national_id, department_id, job_duty_id,
        job_title_id, employment_type_id, employment_status, hire_date, resign_date, mobile_phone, phone_area,
        phone_number, phone_ext, email, address_city, address_district, address_detail, attendance_required,
        attendance_exception_reason, note)
      VALUES (v_no, v_name, v_gender, v_birth, v_national, v_unit, v_duty, v_title, v_kind, v_status, v_hire, v_resign,
        v_mobile, v_area, v_phone, v_ext, v_email, v_city, v_district, v_detail, v_required, v_reason, v_note)
      RETURNING employee_id INTO target_id;
    ELSE
      UPDATE hr.employee AS e SET employee_no = v_no, name = v_name, gender = v_gender, birth_date = v_birth,
        national_id = v_national, department_id = v_unit, job_duty_id = v_duty, job_title_id = v_title,
        employment_type_id = v_kind, employment_status = v_status, hire_date = v_hire, resign_date = v_resign,
        mobile_phone = v_mobile, phone_area = v_area, phone_number = v_phone, phone_ext = v_ext, email = v_email,
        address_city = v_city, address_district = v_district, address_detail = v_detail,
        attendance_required = v_required, attendance_exception_reason = v_reason, note = v_note
      WHERE e.employee_id = target_id
        AND (e.employee_no::text, e.name::text, e.gender::text, e.birth_date, e.national_id::text, e.department_id,
          e.job_duty_id, e.job_title_id, e.employment_type_id, e.employment_status::text, e.hire_date, e.resign_date,
          e.mobile_phone::text, e.phone_area::text, e.phone_number::text, e.phone_ext::text, e.email::text,
          e.address_city::text, e.address_district::text, e.address_detail, e.attendance_required,
          e.attendance_exception_reason, e.note)
        IS DISTINCT FROM (v_no, v_name, v_gender, v_birth, v_national, v_unit, v_duty, v_title, v_kind, v_status, v_hire,
          v_resign, v_mobile, v_area, v_phone, v_ext, v_email, v_city, v_district, v_detail, v_required, v_reason, v_note);
    END IF;
    PERFORM set_config('hr.employee_actor', '', true);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS failed = CONSTRAINT_NAME;
    RETURN CASE failed
      WHEN 'employee_employee_no_key' THEN
        jsonb_build_object('status', 409, 'error', '這個員工編號已有其他員工使用。', 'field', 'employeeNo')
      WHEN 'employee_national_id_key' THEN
        jsonb_build_object('status', 409, 'error', '這個身分證號已登錄在其他員工。', 'field', 'nationalId')
      WHEN 'employee_email_key' THEN
        jsonb_build_object('status', 409, 'error', '這個電子郵件已有其他員工使用。', 'field', 'email')
      ELSE jsonb_build_object('status', 409, 'error', '這筆員工資料與其他員工重複，請重新開啟後再試。')
    END;
  END;

  RETURN jsonb_build_object('employee', hr.employee_maintenance_record(target_id));
END;
$$;

REVOKE ALL ON TABLE hr.employee_change_event FROM PUBLIC;
REVOKE ALL ON SEQUENCE hr.employee_change_event_event_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.employee_national_id_valid(text), hr.employee_change_value(text, jsonb),
  hr.employee_record_change(), hr.employee_maintenance_save(bytea, jsonb)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE hr.employee_change_event FROM %I', principal);
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.employee_change_event_event_id_seq FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.employee_national_id_valid(text), hr.employee_change_value(text, jsonb), '
      'hr.employee_record_change(), hr.employee_maintenance_save(bytea, jsonb) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.employee_maintenance_save(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
