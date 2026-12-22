SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 單位出勤: a manager reads the attendance of the units they manage, judged by the same functions as 打卡紀錄.
-- * hr.access_feature.default_levels accepts 'unit' as well, and the feature unit_attendance is open to unit, department
--   and hospital managers and system administrators, or to people granted it. The other features stay as they are.
-- * hr.unit_attendance_scope finds the units a person sees, and hr.unit_attendance reads a day, a month or one person's
--   month within them. hr.my_unit_attendance is the page's entry for the actual sign-in.
-- * hr.admin_identity_switch_request gains the read-only action unitAttendance; nothing else in it changes.
-- Every function only reads. No table, column, index, view or trigger is added and no existing row changes.

ALTER TABLE hr.access_feature DROP CONSTRAINT access_feature_default_levels_check;
ALTER TABLE hr.access_feature ADD CONSTRAINT access_feature_default_levels_check
  CHECK (default_levels <@ ARRAY['executive', 'department', 'unit', 'admin']::text[]);
COMMENT ON COLUMN hr.access_feature.default_levels IS
  '依職務可使用的層級：executive 院級、department 部級、unit 單位主管、admin 系統管理者';

INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant, sort_order)
VALUES ('unit_attendance', '單位出勤', '查看所轄單位同仁的出勤', ARRAY['unit', 'department', 'executive', 'admin'], true, 40);

-- Every unit for a system administrator; for others the units they currently manage and, when the feature was granted to
-- them, the unit they belong to, each with every unit below it. Belonging to a unit alone shows nothing.
CREATE FUNCTION hr.unit_attendance_scope(p_operator integer)
RETURNS TABLE(department_id integer) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE roots AS (
    SELECT d.department_id FROM hr.department AS d
    WHERE d.parent_id IS NULL AND hr.has_system_admin_grant(p_operator)
    UNION
    SELECT a.department_id FROM hr.approval_active_assignments() AS a WHERE a.employee_id = p_operator
    UNION
    SELECT e.department_id FROM hr.employee AS e
    JOIN hr.access_feature_grant AS g ON g.employee_id = e.employee_id
    WHERE e.employee_id = p_operator AND g.feature_key = 'unit_attendance' AND g.revoked_at IS NULL
  ), reach AS (
    SELECT r.department_id FROM roots AS r
    UNION
    SELECT d.department_id FROM hr.department AS d JOIN reach AS r ON d.parent_id = r.department_id
  )
  SELECT r.department_id FROM reach AS r
$$;

-- { view: 'access' }: { allowed }.
-- { view: 'day', date, unitId? } and { view: 'month', month, unitId? }: the people in the scope, or in one of its units
-- with those below it, by employee number, each with what hr.attendance_shifts says for the day or the month. Staff on
-- unpaid leave are listed, those who left or start later are not. rostered: an effective roster holds a day of theirs in
-- that month. firstMonth and lastMonth: from the first punch or effective roster day in the scope to this month, or to
-- the last month an effective roster reaches.
-- { view: 'person', employeeId, month }: one of them as hr.attendance_month shows it to themselves; a later month that
-- their own roster does not reach opens at this month.
CREATE FUNCTION hr.unit_attendance(p_actor integer, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
DECLARE
  invalid constant jsonb := jsonb_build_object('status', 400, 'error', '查詢的日期有誤。');
  view_ text := p_request->>'view';
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  allowed boolean := hr.access_feature_allowed(p_actor, 'unit_attendance');
  scope integer[];
  units integer[];
  staff integer[];
  picked bigint;
  person jsonb;
  attendance jsonb;
  first_day date;
  last_day date;
  first_month date;
  last_month date;
BEGIN
  IF view_ = 'access' THEN
    RETURN jsonb_build_object('allowed', allowed);
  END IF;
  IF NOT allowed THEN
    RETURN jsonb_build_object('status', 403, 'error', '您沒有使用單位出勤的權限。');
  END IF;
  IF view_ IS NULL OR view_ NOT IN ('day', 'month', 'person') THEN
    RETURN jsonb_build_object('status', 400, 'error', '無法讀取單位出勤。');
  END IF;
  scope := ARRAY(SELECT s.department_id FROM hr.unit_attendance_scope(p_actor) AS s);

  IF view_ = 'person' THEN
    IF coalesce(p_request->>'employeeId', '') ~ '^[1-9][0-9]{0,9}$' THEN
      picked := (p_request->>'employeeId')::bigint;
    END IF;
    SELECT jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
        'unitId', e.department_id, 'unit', d.name, 'jobTitle', j.name, 'onLeave', e.employment_status = 'on_leave')
      INTO person
    FROM hr.employee AS e
    JOIN hr.department AS d ON d.department_id = e.department_id
    LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
    WHERE e.employee_id = picked AND e.department_id = ANY(scope) AND e.employment_status IN ('active', 'on_leave');
    IF person IS NULL THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到可查看的同仁。');
    END IF;
  ELSIF p_request->>'unitId' IS NOT NULL THEN
    IF p_request->>'unitId' ~ '^[1-9][0-9]{0,9}$' THEN
      picked := (p_request->>'unitId')::bigint;
    END IF;
    IF picked IS NULL OR NOT picked = ANY(scope) THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到可查看的單位。');
    END IF;
  END IF;

  IF view_ = 'day' THEN
    IF coalesce(p_request->>'date', '') !~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' THEN RETURN invalid; END IF;
    first_day := (p_request->>'date')::date;
    last_day := first_day;
  ELSE
    IF coalesce(p_request->>'month', '') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN RETURN invalid; END IF;
    first_day := ((p_request->>'month') || '-01')::date;
    last_day := (first_day + interval '1 month')::date - 1;
  END IF;

  staff := ARRAY(SELECT e.employee_id FROM hr.employee AS e
    WHERE e.department_id = ANY(scope) AND e.employment_status IN ('active', 'on_leave'));
  SELECT date_trunc('month', least(this_month, min(greatest(x.earliest, e.hire_date)
        ) FILTER (WHERE x.earliest IS NOT NULL))::timestamp)::date,
      date_trunc('month', greatest(this_month, max(r.latest))::timestamp)::date
    INTO first_month, last_month
  FROM hr.employee AS e
  LEFT JOIN LATERAL (
    SELECT min(d.work_date) AS earliest, max(d.work_date) AS latest
    FROM hr.roster_day AS d JOIN hr.roster_version AS v ON v.version_id = d.version_id
    WHERE d.employee_id = e.employee_id AND v.status = 'effective'
  ) AS r ON true
  LEFT JOIN LATERAL (
    SELECT least(r.earliest, (min(k.first_at) AT TIME ZONE 'Asia/Taipei')::date) AS earliest
    FROM hr.employee_device_mapping AS m
    CROSS JOIN LATERAL (
      SELECT min(p.punched_at) AS first_at FROM hr.raw_punch AS p
      WHERE p.punch_device_id = m.punch_device_id AND p.device_user_no = m.device_user_no
    ) AS k
    WHERE m.employee_id = e.employee_id
  ) AS x ON true
  WHERE e.employee_id = ANY(staff);
  IF first_day < first_month OR first_day >= (last_month + interval '1 month')::date THEN RETURN invalid; END IF;

  IF view_ = 'person' THEN
    attendance := hr.attendance_month(picked::integer, first_day);
    IF attendance ? 'error' AND first_day > this_month THEN
      attendance := hr.attendance_month(picked::integer, this_month);
    END IF;
    IF attendance ? 'error' THEN RETURN attendance; END IF;
    RETURN jsonb_build_object('employee', person, 'attendance', attendance);
  END IF;

  -- The units with staff and those above them, as far as the scope reaches.
  units := ARRAY(
    WITH RECURSIVE lineage AS (
      SELECT e.department_id FROM hr.employee AS e WHERE e.employee_id = ANY(staff)
      UNION
      SELECT d.parent_id FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.department_id
      WHERE d.parent_id = ANY(scope)
    )
    SELECT l.department_id FROM lineage AS l);

  RETURN jsonb_build_object(
    'today', today,
    'firstMonth', to_char(first_month, 'YYYY-MM'),
    'lastMonth', to_char(last_month, 'YYYY-MM'),
    'first', first_day,
    'last', last_day,
    'unitId', picked,
    'units', hr.employee_maintenance_units(units),
    'people', coalesce((
      WITH RECURSIVE below AS (
        SELECT d.department_id FROM hr.department AS d
        WHERE d.department_id = ANY(scope) AND (picked IS NULL OR d.department_id = picked)
        UNION
        SELECT d.department_id FROM hr.department AS d JOIN below AS b ON d.parent_id = b.department_id
      )
      SELECT jsonb_agg(jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
          'unitId', e.department_id, 'unit', d.name, 'jobTitle', j.name, 'onLeave', e.employment_status = 'on_leave',
          'rostered', EXISTS (
            SELECT 1 FROM hr.roster_day AS w JOIN hr.roster_version AS v ON v.version_id = w.version_id
            WHERE w.employee_id = e.employee_id AND v.status = 'effective'
              AND w.work_date >= date_trunc('month', first_day::timestamp)::date
              AND w.work_date < (date_trunc('month', first_day::timestamp) + interval '1 month')::date),
          'longLeaves', hr.long_leaves(ARRAY[e.employee_id], first_day, last_day, true)
        ) || hr.attendance_shifts(e.employee_id, first_day, last_day) ORDER BY e.employee_no, e.employee_id)
      FROM hr.employee AS e
      JOIN hr.department AS d ON d.department_id = e.department_id
      LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
      WHERE e.employee_id = ANY(staff) AND e.department_id IN (SELECT b.department_id FROM below AS b)
        AND (e.hire_date IS NULL OR e.hire_date <= last_day)
    ), '[]'::jsonb));
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
  RETURN invalid;
END;
$function$;

CREATE FUNCTION hr.my_unit_attendance(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.unit_attendance(viewer, p_request);
END;
$function$;

-- As in 20261222230000, plus unitAttendance: 單位出勤 by the switched person's own access and scope.
CREATE OR REPLACE FUNCTION hr.admin_identity_switch_request(p_login bytea, p_switch bytea, p_request jsonb, p_due_day integer, p_hospital_only boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  operator integer;
  target_id integer;
  target jsonb;
  current_switch hr.admin_identity_switch%ROWTYPE;
  original_expiry timestamptz;
  operation text:=p_request->>'action';
  period date;
  result jsonb;
  writes boolean:=operation IN ('start','stop','saveDraft','memberSubmit','memberWithdraw','aggregate',
    'withdraw','approve','return','reject','returnMember','correctionSubmit','correctionWithdraw','approvalReview',
    'leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline');
BEGIN
  IF writes THEN
    SELECT s.expires_at INTO original_expiry FROM hr.line_login_session AS s
    WHERE s.token_hash=p_login AND s.expires_at>clock_timestamp() FOR UPDATE;
  END IF;
  SELECT i.employee_id INTO operator FROM hr.line_login_identity(p_login) AS i;
  IF operator IS NULL OR (writes AND original_expiry IS NULL) THEN
    RETURN hr.roster_approval_error(401,'請重新登入。');
  END IF;
  IF operation='stop' THEN
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login
      AND operator_employee_id=operator AND ended_at IS NULL;
    RETURN jsonb_build_object('ended',true);
  END IF;
  IF writes THEN
    PERFORM 1 FROM hr.system_admin_grant AS g WHERE g.employee_id=operator AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(403,'此操作限系統管理者。'); END IF;
  ELSIF NOT hr.has_system_admin_grant(operator) THEN
    RETURN hr.roster_approval_error(403,'此功能限系統管理者。');
  END IF;

  IF operation='targets' THEN
    RETURN jsonb_build_object('people',coalesce((SELECT jsonb_agg(person ORDER BY (person->>'canReview')::boolean DESC,e.employee_no)
      FROM hr.employee AS e CROSS JOIN LATERAL hr.admin_switch_person(e.employee_id) AS p(person)
      WHERE e.employee_id<>operator AND person IS NOT NULL AND (NOT p_hospital_only OR EXISTS (
        SELECT 1 FROM hr.roster_approval_path(e.department_id) WHERE department_id=1
      ))),'[]'));
  END IF;

  IF operation='start' THEN
    target_id:=(p_request->>'employeeId')::integer;
    target:=hr.admin_switch_person(target_id);
    IF target IS NULL OR target_id=operator OR (p_hospital_only AND NOT EXISTS (
      SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
      WHERE e.employee_id=target_id AND p.department_id=1
    )) THEN RETURN hr.roster_approval_error(404,'找不到可切換的在職員工。'); END IF;
    IF p_switch IS NULL OR octet_length(p_switch)<>32 OR p_switch=p_login OR original_expiry<=clock_timestamp() THEN
      RETURN hr.roster_approval_error(400,'切換工作階段無效，請重試。');
    END IF;
    UPDATE hr.admin_identity_switch SET ended_at=clock_timestamp() WHERE login_hash=p_login AND ended_at IS NULL;
    INSERT INTO hr.admin_identity_switch(operator_employee_id,target_employee_id,login_hash,switch_hash,expires_at)
    VALUES(operator,target_id,p_login,p_switch,original_expiry) RETURNING * INTO current_switch;
    RETURN jsonb_build_object('switchId',current_switch.switch_id::text,'person',target,'expiresAt',original_expiry);
  END IF;

  SELECT s.* INTO current_switch FROM hr.admin_identity_switch AS s WHERE s.switch_hash=p_switch AND s.login_hash=p_login
    AND s.operator_employee_id=operator AND s.ended_at IS NULL AND s.expires_at>clock_timestamp();
  target:=hr.admin_switch_person(current_switch.target_employee_id);
  IF current_switch.switch_id IS NULL OR target IS NULL OR (p_hospital_only AND NOT EXISTS (
    SELECT 1 FROM hr.employee AS e CROSS JOIN LATERAL hr.roster_approval_path(e.department_id) AS p
    WHERE e.employee_id=current_switch.target_employee_id AND p.department_id=1
  )) THEN
    RETURN hr.roster_approval_error(409,'驗收身分已結束，請切回本人。');
  END IF;
  IF operation='status' THEN RETURN jsonb_build_object('switchId',current_switch.switch_id::text,
    'person',target,'expiresAt',current_switch.expires_at); END IF;
  IF operation='workspace' THEN
    RETURN hr.admin_switch_workspace(current_switch.target_employee_id,(p_request->>'unitId')::integer,p_hospital_only);
  END IF;
  IF operation IN ('draft','unitView') THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查班表月份。');
    END IF;
    period:=((p_request->>'month')||'-01')::date;
    result:=CASE operation
      WHEN 'draft' THEN hr.admin_switch_draft(current_switch.target_employee_id,(p_request->>'unitId')::integer,period,p_hospital_only)
      ELSE hr.roster_unit_view(current_switch.target_employee_id,(p_request->>'unitId')::integer,period) END;
    RETURN coalesce(result,hr.roster_approval_error(404,'找不到可查看的排班單位。'));
  END IF;
  IF operation='attendance' THEN
    IF coalesce(p_request->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' THEN
      RETURN hr.roster_approval_error(422,'請檢查打卡紀錄月份。');
    END IF;
    RETURN hr.attendance_month(current_switch.target_employee_id,((p_request->>'month')||'-01')::date);
  END IF;
  IF operation='unitAttendance' THEN
    RETURN hr.unit_attendance(current_switch.target_employee_id,p_request);
  END IF;
  IF operation IN ('corrections','correctionRoute','correctionCase') THEN
    RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('leaves','leaveQuote','leaveRoute','leaveCase','swapPeople','swapDates','swapQuote') THEN
    RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation IN ('approvalInbox','approvalCase') THEN
    RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,NULL);
  END IF;
  IF operation='homeAttention' THEN
    RETURN hr.home_attention_counts(current_switch.target_employee_id,NULL,p_due_day);
  END IF;
  IF operation='homeAttentionItems' THEN
    IF coalesce(p_request->>'card','') NOT IN ('corrections','leave','roster') THEN
      RETURN hr.roster_approval_error(400,'找不到這項功能的待處理事項。');
    END IF;
    RETURN jsonb_build_object('items',coalesce(hr.home_attention_items(current_switch.target_employee_id,NULL,
      p_due_day,p_request->>'card')->(p_request->>'card'),'[]'::jsonb));
  END IF;
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase','reviewInbox') THEN
    RETURN hr.roster_approval_request(current_switch.target_employee_id,p_request,p_due_day);
  END IF;
  IF writes THEN
    IF p_request->>'switchId' IS DISTINCT FROM current_switch.switch_id::text THEN
      RETURN hr.roster_approval_error(409,'驗收身分已變更，請重新載入再操作。');
    END IF;
    IF operation IN ('correctionSubmit','correctionWithdraw') THEN
      RETURN hr.punch_correction_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation IN ('leaveSubmit','leaveWithdraw','swapSubmit','swapConfirm','swapDecline') THEN
      RETURN hr.leave_request_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    IF operation='approvalReview' THEN
      RETURN hr.approval_case_request(current_switch.target_employee_id,p_request,current_switch.switch_id);
    END IF;
    RETURN hr.admin_switch_write(current_switch,p_request,p_due_day);
  END IF;
  RETURN hr.roster_approval_error(400,'無法執行此驗收操作。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(422,'驗收操作資料格式有誤。');
END;
$function$;

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'hr.unit_attendance_scope(integer)', 'hr.unit_attendance(integer, jsonb)', 'hr.my_unit_attendance(bytea, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_unit_attendance(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
