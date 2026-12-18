SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 首頁關注標籤, step two: how many things wait on a person behind each home page card.
-- * hr.home_attention_counts works out the counts, reading only: 補打卡, 請假/調班 and 我的班表 for the person a page
--   shows (an administrator's identity switch included), 我的資料 and 全院行事曆 for the actual sign-in, and for a system
--   administrator 卡機名單查核 and 發信紀錄. 主管簽核 keeps the count it already had.
-- * hr.my_home_attention reads them for the actual sign-in; the identity switch reads the switched person's part
--   through its new read-only action homeAttention. hr.my_calendar_seen records that the sign-in opened 全院行事曆.
-- * New table hr.home_feature_seen keeps when each person last opened 全院行事曆. hr.admin_identity_switch_request is
--   replaced only to add homeAttention. No other table, function, permission or row changes.

-- When each person last opened a page whose label counts what changed since: for now only 全院行事曆.
CREATE TABLE hr.home_feature_seen (
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE CASCADE,
  feature text NOT NULL CHECK (feature IN ('calendar')),
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (employee_id, feature)
);
ALTER TABLE hr.home_feature_seen ENABLE ROW LEVEL SECURITY;

-- The counts keyed by home page card. p_personal is the person 補打卡, 請假/調班 and 我的班表 count for, p_own the actual
-- sign-in for 我的資料, 全院行事曆 and the administrator cards; a part given NULL is left out. A returned case counts for 30
-- days after it was returned, until it is sent again, and only while it can still be sent again.
-- * corrections: the days in this or last month with a missing clock-in or clock-out that can be corrected and has no
--   case for it, for someone who clocks in and has a punch account, plus the days of returned corrections in those
--   months with no newer case for the day; a day counts once.
-- * leave: the 代班 and 調班 waiting for the person to agree, plus returned 請假 starting no earlier than 7 days ago and
--   returned 調班 of a day from today on.
-- * roster: this and next month's personal rosters returned to the person, plus next month's not yet sent from 7 days
--   before the due date (p_due_day of this month, as 我的班表 has it). Left out when p_due_day is not a day of a month.
-- * profile: the sections whose latest request was returned.
-- * calendar: the 節日, 活動 and 公告 still shown that someone else added or changed since the person last opened 全院行事曆,
--   or since the feature went live for someone who never has.
-- * admin/punch-roster: what 卡機名單查核 lists as needing action. admin/email-log: today's failed messages, plus one when
--   the latest finished check failed as a whole.
CREATE FUNCTION hr.home_attention_counts(p_personal integer, p_own integer, p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  this_month date := date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  last_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '1 month')::date;
  next_month date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Taipei') + interval '1 month')::date;
  returned_since timestamptz := statement_timestamp() - interval '30 days';
  went_live constant timestamptz := TIMESTAMPTZ '2026-12-18 12:00:00+08';
  result jsonb := '{}'::jsonb;
BEGIN
  IF p_personal IS NOT NULL THEN
    result := result || jsonb_strip_nulls(jsonb_build_object(
      'corrections', (
        SELECT count(DISTINCT d.work_date) FROM (
          SELECT s.work_date
          FROM hr.employee AS e
          CROSS JOIN LATERAL hr.punch_correction_state(e.employee_id, last_month, next_month - 1) AS s
          WHERE e.employee_id = p_personal AND e.attendance_required
            AND EXISTS (SELECT 1 FROM hr.employee_device_mapping AS m WHERE m.employee_id = e.employee_id)
            AND EXISTS (SELECT 1 FROM unnest(s.apply) AS a(endpoint) WHERE s.day->'shift'->a.endpoint->>'state' = 'missing')
          UNION ALL
          SELECT c.work_date
          FROM hr.punch_correction AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_personal AND c.work_date >= last_month
            AND a.status = 'returned' AND a.closed_at >= returned_since
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
            AND NOT EXISTS (
              SELECT 1 FROM hr.punch_correction AS l JOIN hr.approval_case AS b ON b.case_id = l.case_id
              WHERE l.employee_id = c.employee_id AND l.work_date = c.work_date AND b.case_id > a.case_id
                AND b.status IN ('submitted', 'approved'))
        ) AS d),
      'leave', (
        SELECT count(DISTINCT a.case_id)
        FROM hr.approval_case_step AS s
        JOIN hr.approval_case AS a ON a.case_id = s.case_id
        WHERE s.employee_id = p_personal AND s.action = 'confirm' AND s.status = 'waiting' AND a.status = 'submitted'
      ) + (
        SELECT count(*)
        FROM hr.approval_case AS a
        LEFT JOIN hr.leave_request AS l ON l.case_id = a.case_id
        LEFT JOIN hr.shift_swap AS w ON w.case_id = a.case_id
        WHERE a.employee_id = p_personal AND a.case_type IN ('leave', 'shift_swap')
          AND a.status = 'returned' AND a.closed_at >= returned_since
          AND NOT EXISTS (SELECT 1 FROM hr.approval_case AS n WHERE n.previous_case_id = a.case_id)
          AND CASE a.case_type
            WHEN 'leave' THEN coalesce(
              (SELECT min((x->>'date')::date) FROM jsonb_array_elements(l.shifts) AS x),
              (l.starts_at AT TIME ZONE 'Asia/Taipei')::date) >= today - 7
            ELSE w.work_date >= today END),
      'roster', CASE WHEN p_due_day BETWEEN 1 AND 31 THEN (
        SELECT count(*)
        FROM hr.employee AS e
        CROSS JOIN (VALUES (this_month), (next_month)) AS p(month_start)
        CROSS JOIN LATERAL hr.roster_packet_members(e.department_id, p.month_start, true) AS m
        WHERE e.employee_id = p_personal AND m.employee_id = e.employee_id
          AND (m.status = 'returned' OR (p.month_start = next_month AND m.status = 'draft'
            AND statement_timestamp() >= hr.roster_approval_due(next_month, p_due_day) - interval '7 days'))
      ) END));
  END IF;

  IF p_own IS NOT NULL THEN
    result := result || jsonb_build_object(
      'profile', (
        SELECT count(*) FROM (
          SELECT DISTINCT ON (c.section) a.status, a.closed_at
          FROM hr.profile_change AS c
          JOIN hr.approval_case AS a ON a.case_id = c.case_id
          WHERE c.employee_id = p_own
          ORDER BY c.section, a.case_id DESC
        ) AS latest
        WHERE latest.status = 'returned' AND latest.closed_at >= returned_since),
      'calendar', (
        SELECT count(*) FROM hr.calendar_entry AS c
        WHERE c.deleted_at IS NULL AND c.updated_by_employee_id IS DISTINCT FROM p_own
          AND c.updated_at > coalesce((
            SELECT s.seen_at FROM hr.home_feature_seen AS s WHERE s.employee_id = p_own AND s.feature = 'calendar'
          ), went_live)));
    IF hr.has_system_admin_grant(p_own) THEN
      result := result || jsonb_build_object(
        'admin/punch-roster', (
          SELECT count(*) FROM jsonb_array_elements(hr.punch_roster_findings()->'findings') AS f
          WHERE f->>'level' = 'action'),
        'admin/email-log', (
          SELECT count(*) FROM hr.email_message AS m
          WHERE m.status = 'failed' AND m.created_at >= today::timestamp AT TIME ZONE 'Asia/Taipei'
        ) + (
          SELECT count(*) FROM (
            SELECT r.failure FROM hr.email_run AS r WHERE r.finished_at IS NOT NULL ORDER BY r.run_id DESC LIMIT 1
          ) AS latest
          WHERE latest.failure IS NOT NULL));
    END IF;
  END IF;
  RETURN result;
END;
$$;

-- The counts for the actual sign-in; p_personal false leaves out the part an identity switch reads instead. Returns the
-- counts keyed by home page card, or 401.
CREATE FUNCTION hr.my_home_attention(p_login bytea, p_due_day integer, p_personal boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  RETURN hr.home_attention_counts(CASE WHEN p_personal THEN viewer END, viewer, p_due_day);
END;
$$;

-- Records that the actual sign-in opened 全院行事曆 now, so its label counts only what changes after. Returns
-- { seen: true } or 401. A later time never moves back.
CREATE FUNCTION hr.my_calendar_seen(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;
  INSERT INTO hr.home_feature_seen AS s(employee_id, feature, seen_at) VALUES (viewer, 'calendar', clock_timestamp())
  ON CONFLICT (employee_id, feature) DO UPDATE SET seen_at = greatest(s.seen_at, excluded.seen_at);
  RETURN jsonb_build_object('seen', true);
END;
$$;

-- As in 20261216120000, plus homeAttention: the counts of the switched person's 補打卡, 請假/調班 and 我的班表.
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
  IF operation IN ('state','reviewAccess','reviewUnits','reviewMonth','reviewCase') THEN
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

-- The web server reaches the new table only through the two entry points; the counts are not reachable on their own.
DO $permissions$
DECLARE
  principal name;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.home_feature_seen',
    'FUNCTION hr.home_attention_counts(integer, integer, integer)',
    'FUNCTION hr.my_home_attention(bytea, integer, boolean)',
    'FUNCTION hr.my_calendar_seen(bytea)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_home_attention(bytea, integer, boolean), hr.my_calendar_seen(bytea) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
