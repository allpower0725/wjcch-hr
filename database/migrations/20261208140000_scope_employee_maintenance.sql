SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Employee maintenance, scope and qualifications: a system administrator works on the whole hospital, everyone else on
-- the unit they belong to and the units they manage, each with every unit below it. Nobody but a system administrator
-- moves themselves to another unit, so nobody widens their own scope. The form also edits education and licenses, a
-- save records all its changes as one history entry, and gender is required. Apart from the feature's description no
-- existing row is added, changed or removed.

CREATE FUNCTION hr.employee_maintenance_scope(p_operator integer)
RETURNS TABLE(department_id integer) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE roots AS (
    SELECT d.department_id FROM hr.department AS d
    WHERE d.parent_id IS NULL AND hr.has_system_admin_grant(p_operator)
    UNION
    SELECT e.department_id FROM hr.employee AS e WHERE e.employee_id = p_operator
    UNION
    SELECT a.department_id FROM hr.approval_active_assignments() AS a WHERE a.employee_id = p_operator
  ), reach AS (
    SELECT r.department_id FROM roots AS r
    UNION
    SELECT d.department_id FROM hr.department AS d JOIN reach AS r ON d.parent_id = r.department_id
  )
  SELECT r.department_id FROM reach AS r
$$;

CREATE FUNCTION hr.employee_maintenance_reachable(p_operator integer, p_employee integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.employee AS e
    WHERE e.employee_id = p_employee
      AND e.department_id IN (SELECT s.department_id FROM hr.employee_maintenance_scope(p_operator) AS s)
  )
$$;

-- The units in tree order, each with its depth among the units listed, so a list that starts below the hospital starts
-- at depth 0.
CREATE FUNCTION hr.employee_maintenance_units(p_units integer[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE tree AS (
    SELECT d.department_id, d.parent_id, d.name, ARRAY[d.sort_order::integer, d.department_id] AS path_order
    FROM hr.department AS d WHERE d.parent_id IS NULL
    UNION ALL
    SELECT d.department_id, d.parent_id, d.name, t.path_order || ARRAY[d.sort_order::integer, d.department_id]
    FROM hr.department AS d JOIN tree AS t ON d.parent_id = t.department_id
  ), listed AS (
    SELECT t.department_id, t.parent_id, t.name, t.path_order FROM tree AS t WHERE t.department_id = ANY(p_units)
  ), placed AS (
    SELECT l.department_id, 0 AS depth FROM listed AS l
    WHERE l.parent_id IS NULL OR NOT l.parent_id = ANY(p_units)
    UNION ALL
    SELECT l.department_id, p.depth + 1 FROM listed AS l JOIN placed AS p ON l.parent_id = p.department_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.department_id, 'name', l.name, 'parentId', l.parent_id,
      'depth', p.depth) ORDER BY l.path_order), '[]'::jsonb)
  FROM listed AS l JOIN placed AS p USING (department_id)
$$;

-- The list as in 20261208130000 for the employees in the operator's scope: units in use within the scope for the filter,
-- active units within the scope for the form, and the active license types.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_overview(p_operator integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE allowed AS MATERIALIZED (
    SELECT s.department_id FROM hr.employee_maintenance_scope(p_operator) AS s
  ), visible AS MATERIALIZED (
    SELECT e.* FROM hr.employee AS e WHERE e.department_id IN (SELECT a.department_id FROM allowed AS a)
  ), lineage AS (
    SELECT v.department_id FROM visible AS v
    UNION
    SELECT d.parent_id FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.department_id
    WHERE d.parent_id IS NOT NULL
  ), live AS (
    SELECT d.department_id FROM hr.department AS d WHERE d.parent_id IS NULL AND d.is_active
    UNION ALL
    SELECT d.department_id FROM hr.department AS d JOIN live AS l ON d.parent_id = l.department_id WHERE d.is_active
  )
  SELECT jsonb_build_object(
    'viewerId', p_operator,
    'canEditIdentity', hr.has_system_admin_grant(p_operator),
    'units', hr.employee_maintenance_units(ARRAY(
      SELECT l.department_id FROM lineage AS l WHERE l.department_id IN (SELECT a.department_id FROM allowed AS a))),
    'employees', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
          'unitId', e.department_id, 'unit', d.name, 'jobTitle', jt.name, 'jobDuty', jd.name,
          'employmentType', et.name, 'employment', e.employment_status,
          'hireDate', e.hire_date, 'resignDate', e.resign_date,
          'hasNationalId', e.national_id IS NOT NULL, 'hasBirthDate', e.birth_date IS NOT NULL,
          'avatarUrl', b.picture_url
        ) ORDER BY e.employee_no)
      FROM visible AS e
      LEFT JOIN hr.department AS d ON d.department_id = e.department_id
      LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
      LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
      LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
      LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
    ), '[]'::jsonb),
    'options', jsonb_build_object(
      'units', hr.employee_maintenance_units(ARRAY(
        SELECT l.department_id FROM live AS l WHERE l.department_id IN (SELECT a.department_id FROM allowed AS a))),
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
      ), '[]'::jsonb),
      'licenseTypes', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', o.license_type_id, 'name', o.name) ORDER BY o.name, o.license_type_id)
        FROM hr.license_type AS o WHERE o.is_active
      ), '[]'::jsonb)
    )
  )
$$;

-- The record as in 20261208130000, with the ids the form needs to edit education and licenses.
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
      SELECT jsonb_agg(jsonb_build_object('id', ed.employee_education_id, 'school', ed.school_name,
          'major', ed.major_name, 'highest', ed.is_highest)
        ORDER BY ed.is_highest DESC, ed.school_name, ed.major_name NULLS FIRST, ed.employee_education_id)
      FROM hr.employee_education AS ed WHERE ed.employee_id = e.employee_id
    ), '[]'::jsonb),
    'licenses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', l.employee_license_id, 'licenseTypeId', l.license_type_id,
          'name', l.license_name, 'certificateNo', l.certificate_no,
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

-- An employee outside the operator's scope reads as not found, so the answer does not tell whether one exists.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_detail(p_login bytea, p_employee integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  found_record jsonb;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'employee_maintenance') THEN
    RETURN jsonb_build_object('status', 403, 'error', '沒有使用「員工資料維護」的權限。');
  END IF;

  IF hr.employee_maintenance_reachable(operator_id, p_employee) THEN
    found_record := hr.employee_maintenance_record(p_employee);
  END IF;
  IF found_record IS NULL THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
  END IF;
  RETURN jsonb_build_object('employee', found_record);
END;
$$;

-- One transaction is one history entry per employee and actor: a change joins the employee's latest entry from the same
-- transaction when the actor is the same, so a save is one entry and a later change without an actor is not
-- credited to whoever saved.
ALTER TABLE hr.employee_change_event ADD COLUMN transaction_id xid8;
ALTER TABLE hr.employee_change_event ALTER COLUMN transaction_id SET DEFAULT pg_current_xact_id();

CREATE FUNCTION hr.employee_change_add(p_employee integer, p_action text, p_changes jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor_id constant integer := nullif(current_setting('hr.employee_actor', true), '')::integer;
  open_event bigint;
  open_actor integer;
BEGIN
  SELECT c.event_id, c.actor_employee_id INTO open_event, open_actor FROM hr.employee_change_event AS c
  WHERE c.employee_id = p_employee AND c.transaction_id = pg_current_xact_id()
  ORDER BY c.event_id DESC LIMIT 1;
  IF open_event IS NOT NULL AND open_actor IS NOT DISTINCT FROM actor_id THEN
    IF jsonb_array_length(p_changes) > 0 THEN
      UPDATE hr.employee_change_event AS c SET changes = c.changes || p_changes WHERE c.event_id = open_event;
    END IF;
  ELSIF p_action = 'created' OR jsonb_array_length(p_changes) > 0 THEN
    INSERT INTO hr.employee_change_event(employee_id, action, actor_employee_id, changes)
    VALUES (p_employee, p_action, actor_id, p_changes);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION hr.employee_record_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  changed jsonb := '[]'::jsonb;
  item record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM hr.employee_change_add(NEW.employee_id, 'created', '[]'::jsonb);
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

  PERFORM hr.employee_change_add(NEW.employee_id, 'updated', changed);
  RETURN NULL;
END;
$$;

-- How the history shows one education or license row: the school and major, marked when it is the highest; the license
-- type, number and validity as the detail shows them. License type names are read when the change happens.
CREATE FUNCTION hr.employee_qualification_text(p_table text, p_row jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN p_row IS NULL THEN NULL
    WHEN p_table = 'employee_education' THEN
      concat_ws(' ', p_row ->> 'school_name', p_row ->> 'major_name')
        || CASE WHEN (p_row ->> 'is_highest')::boolean THEN '（最高學歷）' ELSE '' END
    ELSE concat_ws(' ',
      (SELECT t.name::text FROM hr.license_type AS t WHERE t.license_type_id = (p_row ->> 'license_type_id')::integer),
      '證號 ' || (p_row ->> 'certificate_no'),
      CASE WHEN p_row ->> 'valid_from' IS NOT NULL OR p_row ->> 'valid_to' IS NOT NULL
          OR (p_row ->> 'has_no_expiry')::boolean THEN
        coalesce(replace(p_row ->> 'valid_from', '-', '/'), '起日未填') || '–'
          || CASE WHEN (p_row ->> 'has_no_expiry')::boolean THEN '無期限'
            ELSE coalesce(replace(p_row ->> 'valid_to', '-', '/'), '迄日未填') END
      END)
  END
$$;

-- An added row has no before, a removed one no after; a row moved to another employee counts as both.
CREATE FUNCTION hr.employee_qualification_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  field constant text := CASE TG_TABLE_NAME WHEN 'employee_education' THEN 'education' ELSE 'licenses' END;
  before_row jsonb;
  after_row jsonb;
  before_text text;
  after_text text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    before_row := to_jsonb(OLD);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    after_row := to_jsonb(NEW);
  END IF;
  before_text := hr.employee_qualification_text(TG_TABLE_NAME, before_row);
  after_text := hr.employee_qualification_text(TG_TABLE_NAME, after_row);

  IF before_row ->> 'employee_id' IS DISTINCT FROM after_row ->> 'employee_id' THEN
    IF before_row IS NOT NULL THEN
      PERFORM hr.employee_change_add((before_row ->> 'employee_id')::integer, 'updated',
        jsonb_build_array(jsonb_build_object('field', field, 'before', before_text, 'after', NULL)));
    END IF;
    IF after_row IS NOT NULL THEN
      PERFORM hr.employee_change_add((after_row ->> 'employee_id')::integer, 'updated',
        jsonb_build_array(jsonb_build_object('field', field, 'before', NULL, 'after', after_text)));
    END IF;
  ELSIF before_text IS DISTINCT FROM after_text THEN
    PERFORM hr.employee_change_add((after_row ->> 'employee_id')::integer, 'updated',
      jsonb_build_array(jsonb_build_object('field', field, 'before', before_text, 'after', after_text)));
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_employee_education_change
AFTER INSERT OR UPDATE OR DELETE ON hr.employee_education
FOR EACH ROW EXECUTE FUNCTION hr.employee_qualification_change();

CREATE TRIGGER trg_employee_license_change
AFTER INSERT OR UPDATE OR DELETE ON hr.employee_license
FOR EACH ROW EXECUTE FUNCTION hr.employee_qualification_change();

-- The save as in 20261208130000, within the operator's scope, with gender required and the employee's education and
-- licenses saved as listed: rows left out are removed, rows with an id are updated and rows without one are added.
-- A list item's problem names the list, the item's position and the part at fault.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_save(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  malformed constant jsonb := jsonb_build_object('status', 400, 'error', '員工資料的格式有誤，請重新載入後再試。');
  not_found constant jsonb := jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
  spaces constant text := E' \t\r\n　';
  today constant date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  operator_id integer;
  is_admin boolean;
  allowed integer[];
  target_id integer;
  creating boolean;
  stored hr.employee%ROWTYPE;
  input jsonb := p_request -> 'employee';
  read_at timestamptz;
  option_active boolean;
  failed text;
  entry jsonb;
  place integer;
  written integer;
  qualifications_written integer := 0;
  clean_education jsonb := '[]'::jsonb;
  clean_licenses jsonb := '[]'::jsonb;
  highest_seen boolean := false;
  e_school text; e_major text; e_highest boolean;
  l_id integer; l_type integer; l_number text; l_from date; l_to date; l_forever boolean;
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
    OR jsonb_typeof(input -> 'education') IS DISTINCT FROM 'array'
    OR jsonb_typeof(input -> 'licenses') IS DISTINCT FROM 'array'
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

  -- Each list holds at most 20 objects of the documented shape.
  IF jsonb_array_length(input -> 'education') > 20 OR jsonb_array_length(input -> 'licenses') > 20
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(input -> 'education') AS x(item)
      WHERE jsonb_typeof(x.item) IS DISTINCT FROM 'object'
        OR jsonb_typeof(x.item -> 'id') IS NULL OR jsonb_typeof(x.item -> 'id') NOT IN ('number', 'null')
        OR (jsonb_typeof(x.item -> 'id') = 'number' AND x.item ->> 'id' !~ '^[1-9][0-9]{0,8}$')
        OR jsonb_typeof(x.item -> 'highest') IS DISTINCT FROM 'boolean'
        OR EXISTS (
          SELECT 1 FROM unnest(ARRAY['school', 'major']) AS k(key)
          WHERE jsonb_typeof(x.item -> k.key) IS NULL OR jsonb_typeof(x.item -> k.key) NOT IN ('string', 'null')
            OR char_length(x.item ->> k.key) > 2000))
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(input -> 'licenses') AS x(item)
      WHERE jsonb_typeof(x.item) IS DISTINCT FROM 'object'
        OR EXISTS (
          SELECT 1 FROM unnest(ARRAY['id', 'licenseTypeId']) AS k(key)
          WHERE jsonb_typeof(x.item -> k.key) IS NULL OR jsonb_typeof(x.item -> k.key) NOT IN ('number', 'null')
            OR (jsonb_typeof(x.item -> k.key) = 'number' AND x.item ->> k.key !~ '^[1-9][0-9]{0,8}$'))
        OR jsonb_typeof(x.item -> 'noExpiry') IS DISTINCT FROM 'boolean'
        OR jsonb_typeof(x.item -> 'certificateNo') IS NULL
        OR jsonb_typeof(x.item -> 'certificateNo') NOT IN ('string', 'null')
        OR char_length(x.item ->> 'certificateNo') > 2000
        OR EXISTS (
          SELECT 1 FROM unnest(ARRAY['validFrom', 'validTo']) AS k(key)
          WHERE jsonb_typeof(x.item -> k.key) IS NULL OR jsonb_typeof(x.item -> k.key) NOT IN ('string', 'null')
            OR x.item ->> k.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'))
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
    PERFORM max((x.item ->> 'validFrom')::date), max((x.item ->> 'validTo')::date)
    FROM jsonb_array_elements(input -> 'licenses') AS x(item);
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

  is_admin := hr.has_system_admin_grant(operator_id);
  allowed := ARRAY(SELECT s.department_id FROM hr.employee_maintenance_scope(operator_id) AS s);
  IF NOT creating THEN
    SELECT * INTO stored FROM hr.employee AS e WHERE e.employee_id = target_id FOR UPDATE;
    IF NOT FOUND OR NOT stored.department_id = ANY(allowed) THEN
      RETURN not_found;
    ELSIF stored.updated_at IS DISTINCT FROM read_at THEN
      RETURN jsonb_build_object('status', 409, 'error', '這位員工的資料已被其他人更新，請重新開啟後再修改。');
    END IF;
  END IF;

  -- Rows named by id belong to this employee, each named once; a new employee names none.
  IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(input -> 'education') AS x(item)
      WHERE x.item ->> 'id' IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.employee_education AS ed
        WHERE ed.employee_education_id = (x.item ->> 'id')::integer AND ed.employee_id = target_id))
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(input -> 'licenses') AS x(item)
      WHERE x.item ->> 'id' IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.employee_license AS el
        WHERE el.employee_license_id = (x.item ->> 'id')::integer AND el.employee_id = target_id))
    OR (SELECT count(x.item ->> 'id') <> count(DISTINCT x.item ->> 'id')
      FROM jsonb_array_elements(input -> 'education') AS x(item))
    OR (SELECT count(x.item ->> 'id') <> count(DISTINCT x.item ->> 'id')
      FROM jsonb_array_elements(input -> 'licenses') AS x(item))
  THEN
    RETURN malformed;
  END IF;

  IF NOT creating THEN
    IF NOT is_admin THEN
      IF v_no IS DISTINCT FROM stored.employee_no THEN
        RETURN jsonb_build_object('status', 403, 'error', '只有系統管理者可以修改員工編號。', 'field', 'employeeNo');
      ELSIF v_national IS DISTINCT FROM stored.national_id THEN
        RETURN jsonb_build_object('status', 403, 'error', '只有系統管理者可以修改身分證號。', 'field', 'nationalId');
      ELSIF target_id = operator_id AND v_unit IS DISTINCT FROM stored.department_id THEN
        RETURN jsonb_build_object('status', 403, 'error', '不能變更自己的單位。', 'field', 'unitId');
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
  IF v_gender IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇性別。', 'field', 'gender');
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

  -- A unit, duty, title or employment type must still be in use when it is chosen; keeping the current one is fine. A
  -- chosen unit must also be in the operator's scope.
  IF v_unit IS NULL THEN
    RETURN jsonb_build_object('status', 400, 'error', '請選擇單位。', 'field', 'unitId');
  ELSIF creating OR v_unit IS DISTINCT FROM stored.department_id THEN
    SELECT o.is_active INTO option_active FROM hr.department AS o WHERE o.department_id = v_unit;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇單位。', 'field', 'unitId');
    ELSIF NOT option_active THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個單位已停用，請改選其他單位。', 'field', 'unitId');
    ELSIF NOT v_unit = ANY(allowed) THEN
      RETURN jsonb_build_object('status', 403, 'error', '只能選擇管理範圍內的單位。', 'field', 'unitId');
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

  FOR entry, place IN
    SELECT x.item, x.position::integer - 1
    FROM jsonb_array_elements(input -> 'education') WITH ORDINALITY AS x(item, position) ORDER BY x.position
  LOOP
    e_school := nullif(btrim(entry ->> 'school', spaces), '');
    e_major := nullif(btrim(entry ->> 'major', spaces), '');
    e_highest := (entry ->> 'highest')::boolean;
    IF e_school IS NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入學校名稱。', 'field', 'education', 'index', place,
        'part', 'school');
    ELSIF char_length(e_school) > 100 THEN
      RETURN jsonb_build_object('status', 400, 'error', '學校名稱最多 100 字。', 'field', 'education', 'index', place,
        'part', 'school');
    ELSIF char_length(e_major) > 100 THEN
      RETURN jsonb_build_object('status', 400, 'error', '科系最多 100 字。', 'field', 'education', 'index', place,
        'part', 'major');
    ELSIF EXISTS (
      SELECT 1 FROM jsonb_array_elements(clean_education) AS c(item)
      WHERE c.item ->> 'school' = e_school AND c.item ->> 'major' IS NOT DISTINCT FROM e_major) THEN
      RETURN jsonb_build_object('status', 400, 'error', '這筆學歷和前面的重複。', 'field', 'education', 'index', place,
        'part', 'school');
    ELSIF e_highest AND highest_seen THEN
      RETURN jsonb_build_object('status', 400, 'error', '只能指定一筆最高學歷。', 'field', 'education', 'index', place,
        'part', 'highest');
    END IF;
    highest_seen := highest_seen OR e_highest;
    clean_education := clean_education || jsonb_build_array(jsonb_build_object('id', (entry ->> 'id')::integer,
      'school', e_school, 'major', e_major, 'highest', e_highest));
  END LOOP;

  FOR entry, place IN
    SELECT x.item, x.position::integer - 1
    FROM jsonb_array_elements(input -> 'licenses') WITH ORDINALITY AS x(item, position) ORDER BY x.position
  LOOP
    l_id := (entry ->> 'id')::integer;
    l_type := (entry ->> 'licenseTypeId')::integer;
    l_number := nullif(btrim(normalize(coalesce(entry ->> 'certificateNo', ''), NFKC), spaces), '');
    l_forever := (entry ->> 'noExpiry')::boolean;
    l_from := (entry ->> 'validFrom')::date;
    l_to := CASE WHEN NOT l_forever THEN (entry ->> 'validTo')::date END;
    IF l_type IS NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇證照種類。', 'field', 'licenses', 'index', place,
        'part', 'licenseTypeId');
    END IF;
    SELECT o.is_active INTO option_active FROM hr.license_type AS o WHERE o.license_type_id = l_type;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇證照種類。', 'field', 'licenses', 'index', place,
        'part', 'licenseTypeId');
    ELSIF NOT option_active AND l_type IS DISTINCT FROM (
      SELECT el.license_type_id FROM hr.employee_license AS el WHERE el.employee_license_id = l_id) THEN
      RETURN jsonb_build_object('status', 400, 'error', '這個證照種類已停用，請改選其他種類。', 'field', 'licenses',
        'index', place, 'part', 'licenseTypeId');
    ELSIF char_length(l_number) > 100 THEN
      RETURN jsonb_build_object('status', 400, 'error', '證號最多 100 字。', 'field', 'licenses', 'index', place,
        'part', 'certificateNo');
    ELSIF l_from < DATE '1900-01-01' THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入 1900 年以後的日期。', 'field', 'licenses', 'index', place,
        'part', 'validFrom');
    ELSIF l_to < DATE '1900-01-01' THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入 1900 年以後的日期。', 'field', 'licenses', 'index', place,
        'part', 'validTo');
    ELSIF l_to < l_from THEN
      RETURN jsonb_build_object('status', 400, 'error', '迄日不能早於起日。', 'field', 'licenses', 'index', place,
        'part', 'validTo');
    ELSIF EXISTS (
      SELECT 1 FROM jsonb_array_elements(clean_licenses) AS c(item)
      WHERE (c.item ->> 'type')::integer = l_type AND (c.item ->> 'from')::date IS NOT DISTINCT FROM l_from
        AND (c.item ->> 'to')::date IS NOT DISTINCT FROM l_to) THEN
      RETURN jsonb_build_object('status', 400, 'error', '這張證照和前面的重複。', 'field', 'licenses', 'index', place,
        'part', 'licenseTypeId');
    END IF;
    clean_licenses := clean_licenses || jsonb_build_array(jsonb_build_object('id', l_id, 'type', l_type,
      'number', l_number, 'from', l_from, 'to', l_to, 'forever', l_forever));
  END LOOP;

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

  -- The history trigger reads the actor from the transaction; it is set only around these writes.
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

    -- Rows giving up 最高學歷 are saved before the row that takes it, so at most one is marked at any time.
    DELETE FROM hr.employee_education AS ed
    WHERE ed.employee_id = target_id AND ed.employee_education_id <> ALL(ARRAY(
      SELECT (c.item ->> 'id')::integer FROM jsonb_array_elements(clean_education) AS c(item)
      WHERE c.item ->> 'id' IS NOT NULL));
    GET DIAGNOSTICS written = ROW_COUNT;
    qualifications_written := qualifications_written + written;
    FOR entry IN
      SELECT c.item FROM jsonb_array_elements(clean_education) WITH ORDINALITY AS c(item, position)
      WHERE c.item ->> 'id' IS NOT NULL ORDER BY (c.item ->> 'highest')::boolean, c.position
    LOOP
      UPDATE hr.employee_education AS ed SET school_name = entry ->> 'school', major_name = entry ->> 'major',
        is_highest = (entry ->> 'highest')::boolean
      WHERE ed.employee_education_id = (entry ->> 'id')::integer
        AND (ed.school_name::text, ed.major_name::text, ed.is_highest)
          IS DISTINCT FROM (entry ->> 'school', entry ->> 'major', (entry ->> 'highest')::boolean);
      GET DIAGNOSTICS written = ROW_COUNT;
      qualifications_written := qualifications_written + written;
    END LOOP;
    INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
    SELECT target_id, c.item ->> 'school', c.item ->> 'major', (c.item ->> 'highest')::boolean
    FROM jsonb_array_elements(clean_education) WITH ORDINALITY AS c(item, position)
    WHERE c.item ->> 'id' IS NULL ORDER BY c.position;
    GET DIAGNOSTICS written = ROW_COUNT;
    qualifications_written := qualifications_written + written;

    DELETE FROM hr.employee_license AS el
    WHERE el.employee_id = target_id AND el.employee_license_id <> ALL(ARRAY(
      SELECT (c.item ->> 'id')::integer FROM jsonb_array_elements(clean_licenses) AS c(item)
      WHERE c.item ->> 'id' IS NOT NULL));
    GET DIAGNOSTICS written = ROW_COUNT;
    qualifications_written := qualifications_written + written;
    FOR entry IN
      SELECT c.item FROM jsonb_array_elements(clean_licenses) WITH ORDINALITY AS c(item, position)
      WHERE c.item ->> 'id' IS NOT NULL ORDER BY c.position
    LOOP
      UPDATE hr.employee_license AS el SET license_type_id = (entry ->> 'type')::integer,
        certificate_no = entry ->> 'number', valid_from = (entry ->> 'from')::date, valid_to = (entry ->> 'to')::date,
        has_no_expiry = (entry ->> 'forever')::boolean
      WHERE el.employee_license_id = (entry ->> 'id')::integer
        AND (el.license_type_id, el.certificate_no::text, el.valid_from, el.valid_to, el.has_no_expiry)
          IS DISTINCT FROM ((entry ->> 'type')::integer, entry ->> 'number', (entry ->> 'from')::date,
            (entry ->> 'to')::date, (entry ->> 'forever')::boolean);
      GET DIAGNOSTICS written = ROW_COUNT;
      qualifications_written := qualifications_written + written;
    END LOOP;
    INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to, has_no_expiry)
    SELECT target_id, (c.item ->> 'type')::integer, c.item ->> 'number', (c.item ->> 'from')::date,
      (c.item ->> 'to')::date, (c.item ->> 'forever')::boolean
    FROM jsonb_array_elements(clean_licenses) WITH ORDINALITY AS c(item, position)
    WHERE c.item ->> 'id' IS NULL ORDER BY c.position;
    GET DIAGNOSTICS written = ROW_COUNT;
    qualifications_written := qualifications_written + written;

    -- The record's version also covers its education and licenses, so a stale form cannot overwrite them.
    IF NOT creating AND qualifications_written > 0 THEN
      UPDATE hr.employee AS e SET updated_at = now() WHERE e.employee_id = target_id;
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
      WHEN 'employee_education_employee_id_school_name_major_name_key' THEN
        jsonb_build_object('status', 409, 'error', '學歷有重複，請調整後再儲存。', 'field', 'education')
      WHEN 'uq_employee_highest_education' THEN
        jsonb_build_object('status', 409, 'error', '只能指定一筆最高學歷。', 'field', 'education')
      WHEN 'employee_license_employee_id_license_type_id_valid_from_val_key' THEN
        jsonb_build_object('status', 409, 'error', '證照有重複，請調整後再儲存。', 'field', 'licenses')
      ELSE jsonb_build_object('status', 409, 'error', '這筆員工資料與其他員工重複，請重新開啟後再試。')
    END;
  END;

  RETURN jsonb_build_object('employee', hr.employee_maintenance_record(target_id));
END;
$$;

UPDATE hr.access_feature SET description = '新增與編輯所屬單位員工的資料'
WHERE feature_key = 'employee_maintenance' AND description = '新增與編輯全院員工的資料';

REVOKE ALL ON FUNCTION hr.employee_maintenance_scope(integer), hr.employee_maintenance_reachable(integer, integer),
  hr.employee_maintenance_units(integer[]), hr.employee_change_add(integer, text, jsonb),
  hr.employee_qualification_text(text, jsonb), hr.employee_qualification_change()
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.employee_maintenance_scope(integer), '
      'hr.employee_maintenance_reachable(integer, integer), hr.employee_maintenance_units(integer[]), '
      'hr.employee_change_add(integer, text, jsonb), hr.employee_qualification_text(text, jsonb), '
      'hr.employee_qualification_change() FROM %I', principal);
  END LOOP;
END;
$$;

RESET ROLE;
