SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 我的資料, step two: an employee asks to change their own contact details, education or licenses, and the change is
-- written only once it is approved.
-- * Each of the three sections is its own request on the shared approval cases, with one step: the head or acting
--   head of the applicant's first-level department, or the hospital when that department has no head, the applicant
--   sits directly under the hospital or is that head. A hospital manager's own request takes effect at once.
-- * The reviewer is fixed when the request is sent. Approving writes the section as the applicant into the employee
--   record, unless HR changed that section since the request was sent.
-- * One new table and no rows written. hr.approval_case accepts the new case type; hr.my_profile and
--   hr.approval_case_request are replaced, keeping what they returned and did.

ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check
  CHECK (case_type IN ('punch_correction', 'profile_change'));

-- 個人資料 content: the section as it stood when the request was sent and as asked, in the shape the page uses.
CREATE TABLE hr.profile_change (
  case_id bigint PRIMARY KEY REFERENCES hr.approval_case(case_id),
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id),
  section text NOT NULL CHECK (section IN ('contact', 'education', 'licenses')),
  before_value jsonb NOT NULL,
  after_value jsonb NOT NULL,
  note text CHECK (char_length(note) BETWEEN 1 AND 200),
  -- When the approved change was written into the employee record.
  applied_at timestamptz,
  CHECK (jsonb_typeof(before_value) = CASE WHEN section = 'contact' THEN 'object' ELSE 'array' END),
  CHECK (jsonb_typeof(after_value) = jsonb_typeof(before_value))
);
CREATE INDEX ix_profile_change_employee ON hr.profile_change(employee_id, section, case_id);
ALTER TABLE hr.profile_change ENABLE ROW LEVEL SECURITY;

-- One section of an employee's record as the request form holds it, in the order 員工資料維護 lists it.
CREATE FUNCTION hr.profile_change_section(p_employee integer, p_section text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT CASE p_section
    WHEN 'contact' THEN (
      SELECT jsonb_build_object('mobilePhone', e.mobile_phone, 'phoneArea', e.phone_area, 'phoneNumber', e.phone_number,
        'phoneExt', e.phone_ext, 'email', e.email, 'addressCity', e.address_city, 'addressDistrict', e.address_district,
        'addressDetail', e.address_detail)
      FROM hr.employee AS e WHERE e.employee_id = p_employee)
    WHEN 'education' THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', ed.employee_education_id, 'school', ed.school_name,
          'major', ed.major_name, 'highest', ed.is_highest)
        ORDER BY ed.is_highest DESC, ed.school_name, ed.major_name NULLS FIRST, ed.employee_education_id)
      FROM hr.employee_education AS ed WHERE ed.employee_id = p_employee
    ), '[]'::jsonb)
    WHEN 'licenses' THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', l.employee_license_id, 'licenseTypeId', l.license_type_id,
          'name', t.name, 'certificateNo', l.certificate_no, 'validFrom', l.valid_from, 'validTo', l.valid_to,
          'noExpiry', l.has_no_expiry)
        ORDER BY t.name, l.valid_from NULLS FIRST, l.employee_license_id)
      FROM hr.employee_license AS l JOIN hr.license_type AS t ON t.license_type_id = l.license_type_id
      WHERE l.employee_id = p_employee
    ), '[]'::jsonb)
  END
$$;

-- A section in a form that compares regardless of row order and of license type names.
CREATE FUNCTION hr.profile_change_canonical(p_section text, p_value jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN p_section = 'contact' THEN p_value ELSE coalesce((
    SELECT jsonb_agg(x.item - 'name' ORDER BY (x.item ->> 'id')::integer NULLS LAST, (x.item - 'name')::text)
    FROM jsonb_array_elements(p_value) AS x(item)
  ), '[]'::jsonb) END
$$;

-- {value} with a section cleaned as 員工資料維護 saves it, or the first problem in its shape: status, error and the
-- field, row index and part at fault. Rows named by id are the employee's own.
CREATE FUNCTION hr.profile_change_clean(p_employee integer, p_section text, p_value jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  malformed constant jsonb := jsonb_build_object('status', 400, 'error', '申請資料的格式有誤，請重新載入後再試。');
  spaces constant text := E' \t\r\n　';
  contact_keys constant text[] := ARRAY['mobilePhone', 'phoneArea', 'phoneNumber', 'phoneExt', 'email', 'addressCity',
    'addressDistrict', 'addressDetail'];
  entry jsonb;
  place integer;
  clean jsonb := '[]'::jsonb;
  highest_seen boolean := false;
  e_school text; e_major text; e_highest boolean;
  l_id integer; l_type integer; l_name text; l_active boolean; l_number text; l_from date; l_to date; l_forever boolean;
  v_mobile text; v_area text; v_phone text; v_ext text; v_email text; v_city text; v_district text; v_detail text;
BEGIN
  IF p_section = 'contact' THEN
    IF jsonb_typeof(p_value) IS DISTINCT FROM 'object' THEN RETURN malformed; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) AS k(key) WHERE k.key <> ALL(contact_keys))
      OR EXISTS (SELECT 1 FROM unnest(contact_keys) AS k(key)
        WHERE jsonb_typeof(p_value -> k.key) IS NULL OR jsonb_typeof(p_value -> k.key) NOT IN ('string', 'null')
          OR char_length(p_value ->> k.key) > 2000) THEN
      RETURN malformed;
    END IF;
    v_mobile := nullif(regexp_replace(normalize(coalesce(p_value ->> 'mobilePhone', ''), NFKC), '[\s-]', '', 'g'), '');
    v_area := nullif(regexp_replace(normalize(coalesce(p_value ->> 'phoneArea', ''), NFKC), '[\s-]', '', 'g'), '');
    v_phone := nullif(regexp_replace(normalize(coalesce(p_value ->> 'phoneNumber', ''), NFKC), '[\s-]', '', 'g'), '');
    v_ext := nullif(regexp_replace(normalize(coalesce(p_value ->> 'phoneExt', ''), NFKC), '[\s-]', '', 'g'), '');
    v_email := nullif(lower(btrim(normalize(coalesce(p_value ->> 'email', ''), NFKC), spaces)), '');
    v_city := nullif(btrim(p_value ->> 'addressCity', spaces), '');
    v_district := nullif(btrim(p_value ->> 'addressDistrict', spaces), '');
    v_detail := nullif(btrim(p_value ->> 'addressDetail', spaces), '');
    IF v_mobile !~ '^09[0-9]{8}$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '手機須為 09 開頭的 10 位數字。', 'field', 'mobilePhone');
    ELSIF v_area !~ '^0[0-9]{1,3}$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '區碼須為 0 開頭的 2–4 位數字。', 'field', 'phoneArea');
    ELSIF v_phone IS NULL AND v_area IS NOT NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入電話號碼。', 'field', 'phoneNumber');
    ELSIF v_phone !~ '^[0-9]{5,8}$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '電話須為 5–8 位數字。', 'field', 'phoneNumber');
    ELSIF v_ext !~ '^[0-9]{1,6}$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '分機須為 1–6 位數字。', 'field', 'phoneExt');
    ELSIF char_length(v_email) > 100 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
      RETURN jsonb_build_object('status', 400, 'error', '請輸入正確的電子郵件。', 'field', 'email');
    ELSIF char_length(v_city) > 30 THEN
      RETURN jsonb_build_object('status', 400, 'error', '縣市最多 30 字。', 'field', 'addressCity');
    ELSIF char_length(v_district) > 30 THEN
      RETURN jsonb_build_object('status', 400, 'error', '鄉鎮市區最多 30 字。', 'field', 'addressDistrict');
    ELSIF char_length(v_detail) > 200 THEN
      RETURN jsonb_build_object('status', 400, 'error', '地址最多 200 字。', 'field', 'addressDetail');
    ELSIF v_email IS NOT NULL AND EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE lower(e.email) = v_email AND e.employee_id <> p_employee) THEN
      RETURN jsonb_build_object('status', 409, 'error', '這個電子郵件已有其他員工使用。', 'field', 'email');
    END IF;
    RETURN jsonb_build_object('value', jsonb_build_object('mobilePhone', v_mobile, 'phoneArea', v_area,
      'phoneNumber', v_phone, 'phoneExt', v_ext, 'email', v_email, 'addressCity', v_city,
      'addressDistrict', v_district, 'addressDetail', v_detail));
  END IF;

  IF p_section NOT IN ('education', 'licenses') OR jsonb_typeof(p_value) IS DISTINCT FROM 'array' THEN
    RETURN malformed;
  END IF;
  -- At most 20 objects of the documented shape, each row named by id at most once and belonging to the employee.
  IF jsonb_array_length(p_value) > 20
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_value) AS x(item) WHERE jsonb_typeof(x.item) IS DISTINCT FROM 'object')
  THEN
    RETURN malformed;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_value) AS x(item)
    WHERE jsonb_typeof(x.item -> 'id') IS NULL OR jsonb_typeof(x.item -> 'id') NOT IN ('number', 'null')
      OR (jsonb_typeof(x.item -> 'id') = 'number' AND x.item ->> 'id' !~ '^[1-9][0-9]{0,8}$'))
    OR (SELECT count(x.item ->> 'id') <> count(DISTINCT x.item ->> 'id') FROM jsonb_array_elements(p_value) AS x(item))
  THEN
    RETURN malformed;
  END IF;

  IF p_section = 'education' THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_value) AS x(item)
      WHERE EXISTS (SELECT 1 FROM jsonb_object_keys(x.item) AS k(key) WHERE k.key NOT IN ('id', 'school', 'major', 'highest'))
        OR jsonb_typeof(x.item -> 'highest') IS DISTINCT FROM 'boolean'
        OR EXISTS (
          SELECT 1 FROM unnest(ARRAY['school', 'major']) AS k(key)
          WHERE jsonb_typeof(x.item -> k.key) IS NULL OR jsonb_typeof(x.item -> k.key) NOT IN ('string', 'null')
            OR char_length(x.item ->> k.key) > 2000)
        OR (x.item ->> 'id' IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM hr.employee_education AS ed
          WHERE ed.employee_education_id = (x.item ->> 'id')::integer AND ed.employee_id = p_employee)))
    THEN
      RETURN malformed;
    END IF;
    FOR entry, place IN
      SELECT x.item, x.position::integer - 1
      FROM jsonb_array_elements(p_value) WITH ORDINALITY AS x(item, position) ORDER BY x.position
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
        SELECT 1 FROM jsonb_array_elements(clean) AS c(item)
        WHERE c.item ->> 'school' = e_school AND c.item ->> 'major' IS NOT DISTINCT FROM e_major) THEN
        RETURN jsonb_build_object('status', 400, 'error', '這筆學歷和前面的重複。', 'field', 'education', 'index', place,
          'part', 'school');
      ELSIF e_highest AND highest_seen THEN
        RETURN jsonb_build_object('status', 400, 'error', '只能指定一筆最高學歷。', 'field', 'education', 'index', place,
          'part', 'highest');
      END IF;
      highest_seen := highest_seen OR e_highest;
      clean := clean || jsonb_build_array(jsonb_build_object('id', (entry ->> 'id')::integer, 'school', e_school,
        'major', e_major, 'highest', e_highest));
    END LOOP;
    RETURN jsonb_build_object('value', clean);
  END IF;

  -- Licenses may carry the type's name from the page; it is looked up again.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_value) AS x(item)
    WHERE EXISTS (SELECT 1 FROM jsonb_object_keys(x.item) AS k(key)
        WHERE k.key NOT IN ('id', 'licenseTypeId', 'name', 'certificateNo', 'validFrom', 'validTo', 'noExpiry'))
      OR jsonb_typeof(x.item -> 'licenseTypeId') IS NULL OR jsonb_typeof(x.item -> 'licenseTypeId') NOT IN ('number', 'null')
      OR (jsonb_typeof(x.item -> 'licenseTypeId') = 'number' AND x.item ->> 'licenseTypeId' !~ '^[1-9][0-9]{0,8}$')
      OR jsonb_typeof(x.item -> 'noExpiry') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(x.item -> 'name') NOT IN ('string', 'null')
      OR jsonb_typeof(x.item -> 'certificateNo') IS NULL OR jsonb_typeof(x.item -> 'certificateNo') NOT IN ('string', 'null')
      OR char_length(x.item ->> 'certificateNo') > 2000
      OR EXISTS (
        SELECT 1 FROM unnest(ARRAY['validFrom', 'validTo']) AS k(key)
        WHERE jsonb_typeof(x.item -> k.key) IS NULL OR jsonb_typeof(x.item -> k.key) NOT IN ('string', 'null')
          OR x.item ->> k.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
      OR (x.item ->> 'id' IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM hr.employee_license AS el
        WHERE el.employee_license_id = (x.item ->> 'id')::integer AND el.employee_id = p_employee)))
  THEN
    RETURN malformed;
  END IF;
  BEGIN
    PERFORM max((x.item ->> 'validFrom')::date), max((x.item ->> 'validTo')::date)
    FROM jsonb_array_elements(p_value) AS x(item);
  EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
    RETURN malformed;
  END;
  FOR entry, place IN
    SELECT x.item, x.position::integer - 1
    FROM jsonb_array_elements(p_value) WITH ORDINALITY AS x(item, position) ORDER BY x.position
  LOOP
    l_id := (entry ->> 'id')::integer;
    l_type := (entry ->> 'licenseTypeId')::integer;
    l_number := nullif(btrim(normalize(coalesce(entry ->> 'certificateNo', ''), NFKC), spaces), '');
    l_forever := (entry ->> 'noExpiry')::boolean;
    l_from := (entry ->> 'validFrom')::date;
    l_to := CASE WHEN NOT l_forever THEN (entry ->> 'validTo')::date END;
    l_name := NULL;
    SELECT o.name, o.is_active INTO l_name, l_active FROM hr.license_type AS o WHERE o.license_type_id = l_type;
    IF l_name IS NULL THEN
      RETURN jsonb_build_object('status', 400, 'error', '請選擇證照種類。', 'field', 'licenses', 'index', place,
        'part', 'licenseTypeId');
    ELSIF NOT l_active AND l_type IS DISTINCT FROM (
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
      SELECT 1 FROM jsonb_array_elements(clean) AS c(item)
      WHERE (c.item ->> 'licenseTypeId')::integer = l_type AND (c.item ->> 'validFrom')::date IS NOT DISTINCT FROM l_from
        AND (c.item ->> 'validTo')::date IS NOT DISTINCT FROM l_to) THEN
      RETURN jsonb_build_object('status', 400, 'error', '這張證照和前面的重複。', 'field', 'licenses', 'index', place,
        'part', 'licenseTypeId');
    END IF;
    clean := clean || jsonb_build_array(jsonb_build_object('id', l_id, 'licenseTypeId', l_type, 'name', l_name,
      'certificateNo', l_number, 'validFrom', l_from, 'validTo', l_to, 'noExpiry', l_forever));
  END LOOP;
  RETURN jsonb_build_object('value', clean);
END;
$$;

-- Who reviews a request sent now: the head or acting head of the applicant's first-level department; otherwise the
-- hospital, where a hospital manager reviews their own. route_role is the applicant's own lowest role on their path;
-- step_role the reviewer's role in step_unit. No row without a unit.
CREATE FUNCTION hr.profile_change_route(p_employee integer)
RETURNS TABLE(route_unit integer, route_role text, step_unit integer, step_person integer, step_role text,
  step_reason text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  home integer;
  division integer;
  holder integer;
  holder_role text;
BEGIN
  SELECT e.department_id INTO home FROM hr.employee AS e WHERE e.employee_id = p_employee;
  IF home IS NULL THEN RETURN; END IF;
  route_unit := home;
  route_role := coalesce((
    SELECT m.role FROM hr.roster_approval_path(home) AS p
    JOIN hr.approval_active_assignments() AS m ON m.department_id = p.department_id
    WHERE m.employee_id = p_employee ORDER BY p.depth, m.manager_id LIMIT 1
  ), 'employee');
  SELECT p.department_id INTO division FROM hr.roster_approval_path(home) AS p
  JOIN hr.department AS d ON d.department_id = p.department_id
  WHERE d.parent_id = 1 ORDER BY p.depth LIMIT 1;
  IF division IS NOT NULL THEN
    SELECT m.employee_id, m.role INTO holder, holder_role FROM hr.approval_active_assignments() AS m
    WHERE m.department_id = division AND m.role IN ('head', 'acting')
    ORDER BY (m.role = 'head') DESC, m.manager_id LIMIT 1;
    IF holder IS NOT NULL AND holder <> p_employee THEN
      step_unit := division;
      step_person := holder;
      step_role := holder_role;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  step_unit := 1;
  SELECT c.employee_id, c.role, c.reason INTO step_person, step_role, step_reason
  FROM hr.approval_hospital_candidate(1, 'profile_change', CASE WHEN EXISTS (
    SELECT 1 FROM hr.approval_active_assignments() AS m WHERE m.department_id = 1 AND m.employee_id = p_employee
  ) THEN p_employee END) AS c;
  RETURN NEXT;
END;
$$;

-- What 我的資料 shows about requests: the latest one of each section while it waits or was returned, and for 14 days
-- after it was approved or rejected; the license types that can be chosen; and who would review a request sent now.
CREATE FUNCTION hr.profile_change_state(p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'requests', (
      SELECT jsonb_object_agg(s.section, (
        SELECT CASE WHEN a.status IN ('submitted', 'returned')
            OR (a.status IN ('approved', 'rejected') AND a.closed_at >= statement_timestamp() - interval '14 days') THEN
          jsonb_build_object('caseId', a.case_id::text, 'status', a.status, 'submittedAt', a.submitted_at,
            'closedAt', a.closed_at, 'reviewer', n.name,
            'reason', (
              SELECT ev.reason FROM hr.approval_case_event AS ev
              WHERE ev.case_id = a.case_id AND ev.action IN ('return', 'reject') ORDER BY ev.event_id DESC LIMIT 1),
            'blockReason', CASE WHEN a.status = 'submitted' THEN coalesce(a.block_reason, CASE
              WHEN NOT hr.roster_approval_step_active(w.employee_id, w.department_ids, w.hospital_role)
              THEN '審核人已不再擔任主管，請取回後重新送出。' END) END,
            'before', c.before_value, 'after', c.after_value, 'note', c.note,
            'canWithdraw', a.status = 'submitted', 'canResubmit', a.status = 'returned')
          END
        FROM hr.profile_change AS c
        JOIN hr.approval_case AS a ON a.case_id = c.case_id
        JOIN hr.approval_case_step AS w ON w.case_id = a.case_id AND w.position = 1
        LEFT JOIN hr.employee AS n ON n.employee_id = w.employee_id
        WHERE c.employee_id = p_employee AND c.section = s.section
        ORDER BY a.case_id DESC LIMIT 1
      ))
      FROM unnest(ARRAY['contact', 'education', 'licenses']) AS s(section)
    ),
    'licenseTypes', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', t.license_type_id, 'name', t.name) ORDER BY t.name, t.license_type_id)
      FROM hr.license_type AS t WHERE t.is_active
    ), '[]'::jsonb),
    'reviewer', (
      SELECT jsonb_build_object('name', n.name, 'title', j.name, 'unit', d.name, 'role', r.step_role,
        'hospital', r.step_unit = 1, 'self', r.step_person IS NOT DISTINCT FROM p_employee, 'blockReason', r.step_reason)
      FROM hr.profile_change_route(p_employee) AS r
      JOIN hr.department AS d ON d.department_id = r.step_unit
      LEFT JOIN hr.employee AS n ON n.employee_id = r.step_person
      LEFT JOIN hr.job_title AS j ON j.job_title_id = n.job_title_id
    ))
$$;

-- Writes an approved request into the employee record as the applicant, or returns why it cannot: HR changed the
-- section since the request was sent, or what was asked no longer passes, such as an e-mail now used by someone else.
CREATE FUNCTION hr.profile_change_apply(p_case bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  c hr.profile_change%ROWTYPE;
  checked jsonb;
  v jsonb;
  entry jsonb;
  written integer;
  related integer := 0;
BEGIN
  SELECT * INTO STRICT c FROM hr.profile_change WHERE case_id = p_case;
  PERFORM 1 FROM hr.employee AS e WHERE e.employee_id = c.employee_id FOR UPDATE;
  IF hr.profile_change_canonical(c.section, hr.profile_change_section(c.employee_id, c.section))
    IS DISTINCT FROM hr.profile_change_canonical(c.section, c.before_value) THEN
    RETURN jsonb_build_object('status', 409, 'error', '送出後人事已更新這部分資料，請退回讓申請人依最新資料重新送出。');
  END IF;
  checked := hr.profile_change_clean(c.employee_id, c.section, c.after_value);
  IF checked ? 'error' THEN
    RETURN jsonb_build_object('status', 409, 'error', checked ->> 'error');
  END IF;
  v := checked -> 'value';

  -- The history trigger reads the actor from the transaction; it is set only around these writes.
  BEGIN
    PERFORM set_config('hr.employee_actor', c.employee_id::text, true);
    IF c.section = 'contact' THEN
      UPDATE hr.employee AS e SET mobile_phone = v ->> 'mobilePhone', phone_area = v ->> 'phoneArea',
        phone_number = v ->> 'phoneNumber', phone_ext = v ->> 'phoneExt', email = v ->> 'email',
        address_city = v ->> 'addressCity', address_district = v ->> 'addressDistrict',
        address_detail = v ->> 'addressDetail'
      WHERE e.employee_id = c.employee_id;
    ELSIF c.section = 'education' THEN
      -- Rows giving up 最高學歷 are saved before the row that takes it, so at most one is marked at any time.
      DELETE FROM hr.employee_education AS ed
      WHERE ed.employee_id = c.employee_id AND ed.employee_education_id <> ALL(ARRAY(
        SELECT (x.item ->> 'id')::integer FROM jsonb_array_elements(v) AS x(item) WHERE x.item ->> 'id' IS NOT NULL));
      GET DIAGNOSTICS written = ROW_COUNT;
      related := related + written;
      FOR entry IN
        SELECT x.item FROM jsonb_array_elements(v) WITH ORDINALITY AS x(item, position)
        WHERE x.item ->> 'id' IS NOT NULL ORDER BY (x.item ->> 'highest')::boolean, x.position
      LOOP
        UPDATE hr.employee_education AS ed SET school_name = entry ->> 'school', major_name = entry ->> 'major',
          is_highest = (entry ->> 'highest')::boolean
        WHERE ed.employee_education_id = (entry ->> 'id')::integer
          AND (ed.school_name::text, ed.major_name::text, ed.is_highest)
            IS DISTINCT FROM (entry ->> 'school', entry ->> 'major', (entry ->> 'highest')::boolean);
        GET DIAGNOSTICS written = ROW_COUNT;
        related := related + written;
      END LOOP;
      INSERT INTO hr.employee_education(employee_id, school_name, major_name, is_highest)
      SELECT c.employee_id, x.item ->> 'school', x.item ->> 'major', (x.item ->> 'highest')::boolean
      FROM jsonb_array_elements(v) WITH ORDINALITY AS x(item, position)
      WHERE x.item ->> 'id' IS NULL ORDER BY x.position;
      GET DIAGNOSTICS written = ROW_COUNT;
      related := related + written;
    ELSE
      DELETE FROM hr.employee_license AS el
      WHERE el.employee_id = c.employee_id AND el.employee_license_id <> ALL(ARRAY(
        SELECT (x.item ->> 'id')::integer FROM jsonb_array_elements(v) AS x(item) WHERE x.item ->> 'id' IS NOT NULL));
      GET DIAGNOSTICS written = ROW_COUNT;
      related := related + written;
      FOR entry IN
        SELECT x.item FROM jsonb_array_elements(v) WITH ORDINALITY AS x(item, position)
        WHERE x.item ->> 'id' IS NOT NULL ORDER BY x.position
      LOOP
        UPDATE hr.employee_license AS el SET license_type_id = (entry ->> 'licenseTypeId')::integer,
          certificate_no = entry ->> 'certificateNo', valid_from = (entry ->> 'validFrom')::date,
          valid_to = (entry ->> 'validTo')::date, has_no_expiry = (entry ->> 'noExpiry')::boolean
        WHERE el.employee_license_id = (entry ->> 'id')::integer
          AND (el.license_type_id, el.certificate_no::text, el.valid_from, el.valid_to, el.has_no_expiry)
            IS DISTINCT FROM ((entry ->> 'licenseTypeId')::integer, entry ->> 'certificateNo',
              (entry ->> 'validFrom')::date, (entry ->> 'validTo')::date, (entry ->> 'noExpiry')::boolean);
        GET DIAGNOSTICS written = ROW_COUNT;
        related := related + written;
      END LOOP;
      INSERT INTO hr.employee_license(employee_id, license_type_id, certificate_no, valid_from, valid_to, has_no_expiry)
      SELECT c.employee_id, (x.item ->> 'licenseTypeId')::integer, x.item ->> 'certificateNo',
        (x.item ->> 'validFrom')::date, (x.item ->> 'validTo')::date, (x.item ->> 'noExpiry')::boolean
      FROM jsonb_array_elements(v) WITH ORDINALITY AS x(item, position)
      WHERE x.item ->> 'id' IS NULL ORDER BY x.position;
      GET DIAGNOSTICS written = ROW_COUNT;
      related := related + written;
    END IF;
    -- The record's version also covers its education and licenses, so a form 員工資料維護 opened earlier cannot
    -- overwrite them.
    IF related > 0 THEN
      UPDATE hr.employee AS e SET updated_at = now() WHERE e.employee_id = c.employee_id;
    END IF;
    PERFORM set_config('hr.employee_actor', '', true);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('status', 409, 'error', '資料與現有紀錄重複，請退回讓申請人調整後重新送出。');
  END;
  UPDATE hr.profile_change SET applied_at = statement_timestamp() WHERE case_id = p_case;
  RETURN NULL;
END;
$$;

-- One request as a card in 主管簽核: who asked, for which section and where it stands.
CREATE FUNCTION hr.profile_change_card(p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('caseId', a.case_id::text, 'applicant', e.name, 'employeeNo', e.employee_no, 'unit', d.name,
    'section', c.section, 'submittedAt', a.submitted_at, 'closedAt', a.closed_at, 'status', a.status,
    'blockReason', coalesce(a.block_reason, CASE WHEN s.position IS NOT NULL
      AND NOT hr.roster_approval_step_active(s.employee_id, s.department_ids, s.hospital_role)
      THEN '目前關卡的簽核人已失效，需由管理者處理。' END))
  FROM hr.approval_case AS a
  JOIN hr.profile_change AS c ON c.case_id = a.case_id
  JOIN hr.employee AS e ON e.employee_id = a.employee_id
  JOIN hr.department AS d ON d.department_id = a.department_id
  LEFT JOIN LATERAL (
    SELECT w.position, w.employee_id, w.department_ids, w.hospital_role FROM hr.approval_case_step AS w
    WHERE a.status = 'submitted' AND w.case_id = a.case_id AND w.action = 'approve' AND w.status = 'waiting'
    ORDER BY w.position LIMIT 1
  ) AS s ON true
  WHERE a.case_id = p_case
$$;

-- One request as p_actor may see it: the shared case view plus the section before and as asked, or NULL.
CREATE FUNCTION hr.profile_change_detail(p_actor integer, p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT v.body || jsonb_build_object('profile', jsonb_build_object('section', c.section, 'before', c.before_value,
    'after', c.after_value, 'note', c.note, 'appliedAt', c.applied_at))
  FROM hr.profile_change AS c
  CROSS JOIN LATERAL (SELECT hr.approval_case_view(p_actor, c.case_id) AS body) AS v
  WHERE c.case_id = p_case AND v.body IS NOT NULL
$$;

-- What an employee does on 我的資料: send a request for one section (again after a return), and withdraw one that
-- waits. A request a hospital manager reviews themselves is approved and written as it is sent.
CREATE FUNCTION hr.profile_change_request(p_actor integer, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  malformed constant jsonb := jsonb_build_object('status', 400, 'error', '申請資料的格式有誤，請重新載入後再試。');
  labels constant jsonb := '{"contact": "聯絡方式", "education": "學歷", "licenses": "證照"}';
  operation text := p_request ->> 'action';
  v_section text := p_request ->> 'section';
  v_note text;
  v_previous bigint;
  v_case bigint;
  checked jsonb;
  current_value jsonb;
  route record;
  outcome jsonb;
BEGIN
  IF operation = 'profileSubmit' THEN
    IF v_section IS NULL OR NOT labels ? v_section OR NOT p_request ? 'value'
      OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_request) AS k(key)
        WHERE k.key NOT IN ('action', 'section', 'value', 'note', 'previousCaseId'))
      OR jsonb_typeof(p_request -> 'note') NOT IN ('string', 'null')
      OR jsonb_typeof(p_request -> 'previousCaseId') NOT IN ('string', 'null') THEN
      RETURN malformed;
    END IF;
    v_note := nullif(btrim(p_request ->> 'note', E' \t\r\n　'), '');
    IF char_length(v_note) > 200 THEN RETURN hr.roster_approval_error(422, '申請說明最多 200 字。'); END IF;
    IF p_request ->> 'previousCaseId' IS NOT NULL THEN
      IF p_request ->> 'previousCaseId' !~ '^\d{1,18}$' THEN
        RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
      END IF;
      v_previous := (p_request ->> 'previousCaseId')::bigint;
    END IF;

    -- One employee's requests are sent one at a time, so a section never has two waiting at once.
    PERFORM pg_advisory_xact_lock(7102, p_actor);
    IF EXISTS (
      SELECT 1 FROM hr.profile_change AS c JOIN hr.approval_case AS a ON a.case_id = c.case_id
      WHERE c.employee_id = p_actor AND c.section = v_section AND a.status = 'submitted') THEN
      RETURN hr.roster_approval_error(409, format('%s已有審核中的申請，請先取回再修改。', labels ->> v_section));
    END IF;
    IF v_previous IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.approval_case AS a JOIN hr.profile_change AS c ON c.case_id = a.case_id
      WHERE a.case_id = v_previous AND a.employee_id = p_actor AND a.status = 'returned' AND c.section = v_section
        AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = v_previous)) THEN
      RETURN hr.roster_approval_error(422, '找不到可重新送出的退回案件。');
    END IF;
    checked := hr.profile_change_clean(p_actor, v_section, p_request -> 'value');
    IF checked ? 'error' THEN RETURN checked; END IF;
    current_value := hr.profile_change_section(p_actor, v_section);
    IF hr.profile_change_canonical(v_section, checked -> 'value') = hr.profile_change_canonical(v_section, current_value)
    THEN
      RETURN hr.roster_approval_error(422, '資料沒有變更。');
    END IF;
    SELECT * INTO route FROM hr.profile_change_route(p_actor);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(422, '尚未設定所屬單位，無法送出申請。'); END IF;

    BEGIN
      INSERT INTO hr.approval_case(case_type, employee_id, department_id, initiator_role, block_reason, previous_case_id)
      VALUES ('profile_change', p_actor, route.route_unit, route.route_role, route.step_reason, v_previous)
      RETURNING case_id INTO v_case;
      INSERT INTO hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action)
      VALUES (v_case, 1, route.step_person, ARRAY[route.step_unit],
        CASE WHEN route.step_unit = 1 THEN route.step_role END, 'approve');
      INSERT INTO hr.approval_case_event(case_id, actor_id, action) VALUES (v_case, p_actor, 'submit');
      INSERT INTO hr.profile_change(case_id, employee_id, section, before_value, after_value, note)
      VALUES (v_case, p_actor, v_section, current_value, checked -> 'value', v_note);
      IF route.step_person IS DISTINCT FROM p_actor THEN
        RETURN jsonb_build_object('caseId', v_case::text, 'effective', false);
      END IF;
      outcome := hr.approval_case_review(p_actor, v_case, 'approve', 1, NULL, NULL, NULL);
      IF outcome ? 'error' THEN RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = outcome ->> 'error'; END IF;
      outcome := hr.profile_change_apply(v_case);
      IF outcome IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = outcome ->> 'error'; END IF;
      RETURN jsonb_build_object('caseId', v_case::text, 'effective', true);
    EXCEPTION WHEN SQLSTATE 'P7102' THEN
      RETURN hr.roster_approval_error(409, SQLERRM);
    END;
  END IF;

  IF operation = 'profileWithdraw' THEN
    IF coalesce(p_request ->> 'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(404, '找不到這件個人資料申請。');
    END IF;
    v_case := (p_request ->> 'caseId')::bigint;
    IF NOT EXISTS (SELECT 1 FROM hr.approval_case AS a
      WHERE a.case_id = v_case AND a.employee_id = p_actor AND a.case_type = 'profile_change') THEN
      RETURN hr.roster_approval_error(404, '找不到這件個人資料申請。');
    END IF;
    RETURN hr.approval_case_review(p_actor, v_case, 'withdraw', NULL, NULL, NULL, NULL);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查個人資料申請操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN malformed;
END;
$$;

-- 我的資料 requests of the signed-in employee. Like the page, they follow the actual sign-in, never an identity switch.
CREATE FUNCTION hr.my_profile_change(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.profile_change_request(viewer, p_request);
END;
$$;

-- 我的資料 also carries the state of its requests, the license types and the reviewer; the record is as before.
CREATE OR REPLACE FUNCTION hr.my_profile(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
  detail jsonb;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  detail := hr.employee_maintenance_record(viewer);
  RETURN jsonb_build_object(
    'today', (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date,
    'profile', jsonb_build_object(
      'employeeNo', detail -> 'employeeNo', 'name', detail -> 'name', 'gender', detail -> 'gender',
      'birthDate', detail -> 'birthDate',
      'nationalId', to_jsonb(left(detail ->> 'nationalId', 3) || '*****' || right(detail ->> 'nationalId', 2)),
      'unitPath', detail -> 'unitPath', 'jobTitle', detail -> 'jobTitle', 'jobDuty', detail -> 'jobDuty',
      'employmentType', detail -> 'employmentType', 'employment', detail -> 'employment',
      'hireDate', detail -> 'hireDate',
      'mobilePhone', detail -> 'mobilePhone', 'phoneArea', detail -> 'phoneArea',
      'phoneNumber', detail -> 'phoneNumber', 'phoneExt', detail -> 'phoneExt', 'email', detail -> 'email',
      'addressCity', detail -> 'addressCity', 'addressDistrict', detail -> 'addressDistrict',
      'addressDetail', detail -> 'addressDetail', 'avatarUrl', detail -> 'avatarUrl',
      'managerRoles', coalesce((
        SELECT jsonb_agg(jsonb_build_object('unitPath', m -> 'unitPath', 'role', m -> 'role', 'start', m -> 'start',
            'end', m -> 'end') ORDER BY n)
        FROM jsonb_array_elements(detail -> 'managerRoles') WITH ORDINALITY AS r(m, n)
      ), '[]'::jsonb),
      'education', detail -> 'education',
      'licenses', detail -> 'licenses')) || hr.profile_change_state(viewer);
END;
$$;

-- 主管簽核 handles 個人資料 requests beside punch corrections: the inbox by type, one case, and reviewing it. An
-- approved request is written in the same step, or the approval does not happen. Punch corrections work as before.
CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
  v_type text;
  outcome jsonb;
  problem jsonb;
BEGIN
  IF operation = 'approvalInbox' THEN
    v_type := p_request->>'type';
    IF v_type IS NULL OR v_type NOT IN ('punch_correction', 'profile_change') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = v_type AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action = 'approve' AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(a.case_id)
          ELSE hr.profile_change_card(a.case_id) END ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = v_type AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(CASE v_type WHEN 'punch_correction' THEN hr.punch_correction_card(r.case_id)
          ELSE hr.profile_change_card(r.case_id) END ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = v_type
          GROUP BY ev.case_id
        ) AS r
      ), '[]'::jsonb));
  END IF;

  IF operation IN ('approvalCase', 'approvalReview') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    SELECT a.case_type INTO v_type FROM hr.approval_case AS a WHERE a.case_id = v_case;
    IF operation = 'approvalCase' THEN
      IF v_type = 'profile_change' THEN
        RETURN coalesce(hr.profile_change_detail(p_actor, v_case),
          hr.roster_approval_error(404, '找不到這件個人資料申請。'));
      END IF;
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件補打卡申請。'));
    END IF;
    IF v_type IS NULL THEN
      RETURN hr.roster_approval_error(404, '找不到這件補打卡申請。');
    END IF;
    IF p_request->>'decision' IS NULL OR p_request->>'decision' NOT IN ('approve', 'return', 'reject') THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核動作。');
    END IF;
    IF jsonb_typeof(p_request->'position') IS DISTINCT FROM 'number' OR p_request->>'position' !~ '^\d{1,9}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核關卡。');
    END IF;
    IF p_request->>'hospitalAction' IS NOT NULL AND p_request->>'hospitalAction' NOT IN ('approve', 'notify') THEN
      RETURN hr.roster_approval_error(400, '請檢查院級動作。');
    END IF;
    IF v_type = 'punch_correction' THEN
      RETURN hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
    END IF;
    BEGIN
      outcome := hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
        p_request->>'reason', p_request->>'hospitalAction', p_switch);
      IF outcome ? 'error' OR NOT (outcome->>'effective')::boolean THEN
        RETURN outcome;
      END IF;
      problem := hr.profile_change_apply(v_case);
      IF problem IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P7102', MESSAGE = problem->>'error';
      END IF;
      RETURN outcome;
    EXCEPTION WHEN SQLSTATE 'P7102' THEN
      RETURN hr.roster_approval_error(409, SQLERRM);
    END;
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查簽核操作。');
END;
$$;

-- Only the web server reaches the new table, through the two SECURITY DEFINER entries of 我的資料 and 主管簽核.
DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.profile_change',
    'FUNCTION hr.profile_change_section(integer, text)',
    'FUNCTION hr.profile_change_canonical(text, jsonb)',
    'FUNCTION hr.profile_change_clean(integer, text, jsonb)',
    'FUNCTION hr.profile_change_route(integer)',
    'FUNCTION hr.profile_change_state(integer)',
    'FUNCTION hr.profile_change_apply(bigint)',
    'FUNCTION hr.profile_change_card(bigint)',
    'FUNCTION hr.profile_change_detail(integer, bigint)',
    'FUNCTION hr.profile_change_request(integer, jsonb)',
    'FUNCTION hr.my_profile_change(bytea, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_profile_change(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
