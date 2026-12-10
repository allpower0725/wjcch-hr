-- Compensating script for 20261211090000_add_profile_changes.
-- Run as the database owner in one transaction (psql -1), after the web version without 我的資料 requests is deployed
-- again. It puts back hr.my_profile (20261210230000) and hr.approval_case_request (20261210220000), deletes every
-- 個人資料 request with its shared approval case, steps and events, drops the new functions and table, restores the
-- case type check and removes the journal row. Export the requests first if they must be kept. Changes already
-- approved stay in the employee records. CREATE OR REPLACE keeps the owner and grants of the two functions put back.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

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
      'licenses', detail -> 'licenses'));
END;
$$;

CREATE OR REPLACE FUNCTION hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text := p_request->>'action';
  since timestamptz := statement_timestamp() - interval '30 days';
  v_case bigint;
BEGIN
  IF operation = 'approvalInbox' THEN
    IF p_request->>'type' IS DISTINCT FROM 'punch_correction' THEN
      RETURN hr.roster_approval_error(400, '請檢查簽核類型。');
    END IF;
    RETURN jsonb_build_object(
      'waiting', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(a.case_id) ORDER BY a.submitted_at, a.case_id)
        FROM hr.approval_case AS a
        WHERE a.case_type = 'punch_correction' AND a.status = 'submitted' AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'approve' AND s.status = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM hr.approval_case_step AS e WHERE e.case_id = a.case_id
              AND e.action = 'approve' AND e.status = 'waiting' AND e.position < s.position))
      ), '[]'::jsonb),
      'notices', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(a.case_id) ORDER BY a.closed_at DESC, a.case_id DESC)
        FROM hr.approval_case AS a
        WHERE a.case_type = 'punch_correction' AND a.closed_at >= since AND EXISTS (
          SELECT 1 FROM hr.approval_case_step AS s
          WHERE s.case_id = a.case_id AND s.employee_id = p_actor AND s.action = 'notify' AND s.status = 'notified')
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(hr.punch_correction_card(r.case_id) ORDER BY r.last_at DESC, r.case_id DESC)
        FROM (
          SELECT ev.case_id, max(ev.created_at) AS last_at
          FROM hr.approval_case_event AS ev JOIN hr.approval_case AS a ON a.case_id = ev.case_id
          WHERE ev.actor_id = p_actor AND ev.action IN ('approve', 'return', 'reject')
            AND ev.created_at >= since AND a.case_type = 'punch_correction'
          GROUP BY ev.case_id
        ) AS r
      ), '[]'::jsonb));
  END IF;

  IF operation IN ('approvalCase', 'approvalReview') THEN
    IF coalesce(p_request->>'caseId', '') !~ '^\d{1,18}$' THEN
      RETURN hr.roster_approval_error(400, '請檢查補打卡申請。');
    END IF;
    v_case := (p_request->>'caseId')::bigint;
    IF operation = 'approvalCase' THEN
      RETURN coalesce(hr.punch_correction_detail(p_actor, v_case), hr.roster_approval_error(404, '找不到這件補打卡申請。'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM hr.approval_case WHERE case_id = v_case AND case_type = 'punch_correction') THEN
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
    RETURN hr.approval_case_review(p_actor, v_case, p_request->>'decision', (p_request->>'position')::integer,
      p_request->>'reason', p_request->>'hospitalAction', p_switch);
  END IF;
  RETURN hr.roster_approval_error(400, '請檢查簽核操作。');
END;
$$;

DROP FUNCTION hr.my_profile_change(bytea, jsonb), hr.profile_change_request(integer, jsonb),
  hr.profile_change_detail(integer, bigint), hr.profile_change_card(bigint), hr.profile_change_apply(bigint),
  hr.profile_change_state(integer), hr.profile_change_route(integer), hr.profile_change_clean(integer, text, jsonb),
  hr.profile_change_canonical(text, jsonb), hr.profile_change_section(integer, text);
DROP TABLE hr.profile_change;
DELETE FROM hr.approval_case_event WHERE case_id IN (SELECT case_id FROM hr.approval_case WHERE case_type = 'profile_change');
DELETE FROM hr.approval_case_step WHERE case_id IN (SELECT case_id FROM hr.approval_case WHERE case_type = 'profile_change');
DELETE FROM hr.approval_case WHERE case_type = 'profile_change';
ALTER TABLE hr.approval_case DROP CONSTRAINT approval_case_case_type_check;
ALTER TABLE hr.approval_case ADD CONSTRAINT approval_case_case_type_check CHECK (case_type IN ('punch_correction'));

RESET ROLE;

DELETE FROM db_migrations.hr WHERE version = '20261211090000_add_profile_changes';
