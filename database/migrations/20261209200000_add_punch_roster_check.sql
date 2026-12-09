SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 卡機名單查核: a read-only check of the active punch devices, their user lists and the punch account mappings, for
-- system administrators. Every function here is IMMUTABLE or STABLE, so none of them can add, change or remove a row;
-- fixes are made in employee maintenance or on the devices, and the next check no longer lists them. No table, column,
-- index, view, trigger or setting is added, and no row is written.

-- A name as the checks compare it: compatibility forms folded (full-width to half-width) and every space removed.
CREATE FUNCTION hr.punch_name_key(p_name text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT nullif(regexp_replace(normalize(coalesce(p_name, ''), NFKC), '\s', '', 'g'), '')
$$;

-- Everything the check page shows, computed from the current data. A device's current user list is the users seen in
-- its latest full sync; a user missing from it was deleted on the device. Characters a device could not show (stored
-- as ? or as the replacement character) match any characters when names are compared. Problems that cannot be fixed
-- fade out instead: unattributed punches and punches after a resignation count for 60 days, punches before the hire
-- date only for employees hired in the last 90 days.
CREATE FUNCTION hr.punch_roster_findings()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH device AS (
    SELECT d.punch_device_id AS device_id, d.name::text AS name, d.last_seen_at, d.users_synced_at, d.record_count,
      d.user_count, d.clock_offset_seconds,
      (SELECT count(*) FROM hr.raw_punch AS r WHERE r.punch_device_id = d.punch_device_id) AS saved
    FROM hr.punch_device AS d
    WHERE d.is_active
  ), listed AS (
    SELECT u.punch_device_id AS device_id, u.device_user_no::text AS account, u.name::text AS name, k.name_key,
      k.name_key IS NOT NULL AND k.name_key !~ ('^[?' || chr(65533) || ']+$') AS readable,
      regexp_replace(replace(replace(replace(k.name_key, '\', '\\'), '%', '\%'), '_', '\_'),
        '[?' || chr(65533) || ']+', '_%', 'g') AS pattern
    FROM hr.punch_device_user AS u
    JOIN device AS d ON d.device_id = u.punch_device_id
    CROSS JOIN LATERAL (SELECT hr.punch_name_key(u.name) AS name_key) AS k
    WHERE d.users_synced_at IS NOT NULL AND u.last_synced_at >= d.users_synced_at
  ), mapped AS (
    SELECT m.punch_device_id AS device_id, m.device_user_no::text AS account, m.employee_id
    FROM hr.employee_device_mapping AS m
    JOIN device AS d ON d.device_id = m.punch_device_id
  ), person AS (
    SELECT e.employee_id, e.employee_no::text AS employee_no, hr.punch_name_key(e.name) AS name_key,
      e.employment_status::text AS employment, e.attendance_required, e.hire_date, e.resign_date,
      jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'unit', u.name,
        'employment', e.employment_status, 'hireDate', e.hire_date, 'resignDate', e.resign_date) AS card
    FROM hr.employee AS e
    LEFT JOIN hr.department AS u ON u.department_id = e.department_id
  ), punch AS (
    SELECT r.punch_device_id AS device_id, r.device_user_no::text AS account, count(*) AS total,
      count(*) FILTER (WHERE r.punched_at >= now() - interval '60 days') AS recent,
      min(r.punched_at) AS first_at, max(r.punched_at) AS last_at
    FROM hr.raw_punch AS r
    JOIN device AS d ON d.device_id = r.punch_device_id
    GROUP BY r.punch_device_id, r.device_user_no
  ), account_punch AS (
    SELECT p.account, sum(p.total) AS total, min(p.first_at) AS first_at, max(p.last_at) AS last_at
    FROM punch AS p
    GROUP BY p.account
  ), unlinked AS (
    -- Accounts on a device's current list that no employee is mapped to on that device.
    SELECT l.account, array_agg(l.device_id ORDER BY l.device_id) AS devices
    FROM listed AS l
    WHERE NOT EXISTS (SELECT 1 FROM mapped AS m WHERE m.device_id = l.device_id AND m.account = l.account)
    GROUP BY l.account
  ), used AS (
    SELECT u.device_user_no::text AS account FROM hr.punch_device_user AS u WHERE u.device_user_no ~ '^9[0-9]{3}$'
    UNION
    SELECT m.device_user_no::text FROM hr.employee_device_mapping AS m WHERE m.device_user_no ~ '^9[0-9]{3}$'
    UNION
    SELECT r.device_user_no::text FROM hr.raw_punch AS r WHERE r.device_user_no ~ '^9[0-9]{3}$' GROUP BY r.device_user_no
  ), finding AS (
    SELECT 1 AS position, lpad(d.device_id::text, 10, '0') AS sort,
      jsonb_build_object('check', 'device_offline', 'level', 'action', 'device', d.device_id,
        'lastSeenAt', d.last_seen_at) AS item
    FROM device AS d
    WHERE d.last_seen_at IS NULL OR d.last_seen_at < now() - interval '30 minutes'

    UNION ALL
    SELECT 2, lpad(d.device_id::text, 10, '0'),
      jsonb_build_object('check', 'roster_stale', 'level', 'action', 'device', d.device_id,
        'usersSyncedAt', d.users_synced_at)
    FROM device AS d
    WHERE d.users_synced_at IS NULL OR d.users_synced_at < now() - interval '26 hours'

    UNION ALL
    SELECT 3, lpad(d.device_id::text, 10, '0'),
      jsonb_build_object('check', 'clock_drift', 'level', 'action', 'device', d.device_id,
        'offset', d.clock_offset_seconds)
    FROM device AS d
    WHERE abs(d.clock_offset_seconds) >= 60

    UNION ALL
    SELECT 4, lpad(d.device_id::text, 10, '0'),
      jsonb_build_object('check', 'records_pending', 'level', 'notice', 'device', d.device_id,
        'recordCount', d.record_count, 'savedCount', d.saved)
    FROM device AS d
    WHERE d.record_count > d.saved

    -- An account on a device list with no employee: kept by another device's mapping, matching an employee's name,
    -- used in the last 60 days, or idle.
    UNION ALL
    SELECT 5, lpad(u.account, 24, '0'),
      jsonb_build_object('check', 'unmapped', 'level', 'action',
        'kind', CASE WHEN h.holders IS NOT NULL THEN 'partial' WHEN c.candidates IS NOT NULL THEN 'same_name'
          WHEN ap.last_at >= now() - interval '60 days' THEN 'recent' ELSE 'idle' END,
        'account', u.account, 'devices', to_jsonb(u.devices),
        'names', (SELECT jsonb_agg(jsonb_build_object('device', l.device_id, 'name', l.name) ORDER BY l.device_id)
          FROM listed AS l WHERE l.account = u.account),
        'punches', CASE WHEN ap.account IS NOT NULL THEN
          jsonb_build_object('total', ap.total, 'firstAt', ap.first_at, 'lastAt', ap.last_at) END,
        'holders', coalesce(h.holders, '[]'::jsonb), 'candidates', coalesce(c.candidates, '[]'::jsonb))
    FROM unlinked AS u
    LEFT JOIN account_punch AS ap ON ap.account = u.account
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(p.card ORDER BY p.employee_no) AS holders
      FROM person AS p
      WHERE EXISTS (SELECT 1 FROM mapped AS m WHERE m.employee_id = p.employee_id AND m.account = u.account)
    ) AS h
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('employee', p.card, 'accounts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('account', a.account, 'lastPunchAt', own.last_at)
            ORDER BY lpad(a.account, 24, '0'))
          FROM (SELECT DISTINCT m.account FROM mapped AS m WHERE m.employee_id = p.employee_id) AS a
          LEFT JOIN account_punch AS own ON own.account = a.account), '[]'::jsonb)) ORDER BY p.employee_no) AS candidates
      FROM person AS p
      WHERE p.employment <> 'resigned' AND EXISTS (
        SELECT 1 FROM listed AS l WHERE l.account = u.account AND l.readable AND p.name_key LIKE l.pattern)
    ) AS c

    -- Punches of the last 60 days on a device that neither lists nor maps the account.
    UNION ALL
    SELECT 6, lpad(x.account, 24, '0'),
      jsonb_build_object('check', 'unattributed', 'level', 'notice', 'account', x.account,
        'devices', to_jsonb(x.devices), 'recent', x.recent, 'lastAt', x.last_at,
        'holders', coalesce((SELECT jsonb_agg(p.card ORDER BY p.employee_no) FROM person AS p
          WHERE EXISTS (SELECT 1 FROM mapped AS m WHERE m.employee_id = p.employee_id AND m.account = x.account)),
          '[]'::jsonb))
    FROM (
      SELECT p.account, array_agg(p.device_id ORDER BY p.device_id) AS devices, sum(p.recent) AS recent,
        max(p.last_at) AS last_at
      FROM punch AS p
      WHERE p.recent > 0
        AND NOT EXISTS (SELECT 1 FROM mapped AS m WHERE m.device_id = p.device_id AND m.account = p.account)
        AND NOT EXISTS (SELECT 1 FROM listed AS l WHERE l.device_id = p.device_id AND l.account = p.account)
        AND NOT EXISTS (SELECT 1 FROM unlinked AS u WHERE u.account = p.account)
      GROUP BY p.account
    ) AS x

    -- Active employees who punch but have no account on any active device, with listed unmapped accounts in their name.
    UNION ALL
    SELECT 7, p.employee_no,
      jsonb_build_object('check', 'no_account', 'level', 'action', 'employee', p.card,
        'candidates', coalesce((
          SELECT jsonb_agg(jsonb_build_object('account', u.account,
              'name', (SELECT l.name FROM listed AS l WHERE l.account = u.account ORDER BY l.device_id LIMIT 1),
              'lastPunchAt', ap.last_at) ORDER BY lpad(u.account, 24, '0'))
          FROM unlinked AS u
          LEFT JOIN account_punch AS ap ON ap.account = u.account
          WHERE NOT EXISTS (SELECT 1 FROM mapped AS m WHERE m.account = u.account)
            AND EXISTS (SELECT 1 FROM listed AS l WHERE l.account = u.account AND l.readable AND p.name_key LIKE l.pattern)
        ), '[]'::jsonb))
    FROM person AS p
    WHERE EXISTS (SELECT 1 FROM device) AND p.employment = 'active' AND p.attendance_required
      AND NOT EXISTS (SELECT 1 FROM mapped AS m WHERE m.employee_id = p.employee_id)

    -- A mapped account missing from a device's current list.
    UNION ALL
    SELECT 8, p.employee_no || ' ' || lpad(m.account, 24, '0'),
      jsonb_build_object('check', 'missing_on_device', 'level', 'action', 'employee', p.card, 'account', m.account,
        'devices', jsonb_agg(m.device_id ORDER BY m.device_id))
    FROM mapped AS m
    JOIN person AS p ON p.employee_id = m.employee_id
    JOIN device AS d ON d.device_id = m.device_id
    WHERE p.employment <> 'resigned' AND d.users_synced_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM listed AS l WHERE l.device_id = m.device_id AND l.account = m.account)
    GROUP BY p.employee_no, p.card, m.account

    -- An employee mapped to different accounts, or on only some of the active devices.
    UNION ALL
    SELECT 9, p.employee_no,
      jsonb_build_object('check', 'split_accounts', 'level', 'action', 'employee', p.card,
        'accounts', jsonb_agg(jsonb_build_object('device', m.device_id, 'account', m.account)
          ORDER BY m.device_id, lpad(m.account, 24, '0')))
    FROM mapped AS m
    JOIN person AS p ON p.employee_id = m.employee_id
    WHERE p.employment <> 'resigned'
    GROUP BY p.employee_no, p.card
    HAVING count(DISTINCT m.account) > 1 OR count(DISTINCT m.device_id) < (SELECT count(*) FROM device)

    -- One account under different names on the devices.
    UNION ALL
    SELECT 10, lpad(l.account, 24, '0'),
      jsonb_build_object('check', 'names_differ', 'level', 'action', 'account', l.account,
        'names', jsonb_agg(jsonb_build_object('device', l.device_id, 'name', l.name) ORDER BY l.device_id),
        'employees', coalesce((SELECT jsonb_agg(p.card ORDER BY p.employee_no) FROM person AS p
          WHERE EXISTS (SELECT 1 FROM mapped AS m WHERE m.employee_id = p.employee_id AND m.account = l.account)),
          '[]'::jsonb))
    FROM listed AS l
    GROUP BY l.account
    HAVING count(*) > 1 AND count(DISTINCT coalesce(l.name_key, '')) > 1

    -- The device name of a mapped account is missing, unreadable or another person's.
    UNION ALL
    SELECT 11, p.employee_no || ' ' || lpad(m.account, 24, '0') || ' ' || k.kind,
      jsonb_build_object('check', 'name_mismatch', 'level', CASE k.kind WHEN 'different' THEN 'action' ELSE 'notice' END,
        'kind', k.kind, 'employee', p.card, 'account', m.account,
        'names', jsonb_agg(jsonb_build_object('device', l.device_id, 'name', l.name) ORDER BY l.device_id),
        'lastPunchAt', (SELECT ap.last_at FROM account_punch AS ap WHERE ap.account = m.account),
        'owners', coalesce((SELECT jsonb_agg(o.card ORDER BY o.employee_no) FROM person AS o
          WHERE o.employee_id <> p.employee_id AND o.employment <> 'resigned' AND EXISTS (
            SELECT 1 FROM listed AS n WHERE n.account = m.account AND n.readable AND o.name_key LIKE n.pattern)),
          '[]'::jsonb))
    FROM mapped AS m
    JOIN listed AS l ON l.device_id = m.device_id AND l.account = m.account
    JOIN person AS p ON p.employee_id = m.employee_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN l.name_key IS NULL THEN 'blank' WHEN NOT l.readable THEN 'unreadable'
        WHEN p.name_key IS NULL OR NOT p.name_key LIKE l.pattern THEN 'different' END AS kind
    ) AS k
    WHERE p.employment <> 'resigned' AND k.kind IS NOT NULL
    GROUP BY p.employee_id, p.employee_no, p.card, m.account, k.kind

    -- An employee hired in the last 90 days whose account has punches from before the hire date.
    UNION ALL
    SELECT 12, b.employee_no || ' ' || lpad(b.account, 24, '0'),
      jsonb_build_object('check', 'before_hire', 'level', CASE WHEN b.since = 0 THEN 'action' ELSE 'notice' END,
        'employee', b.card, 'account', b.account, 'before', b.before, 'firstAt', b.first_at,
        'lastBeforeAt', b.last_before_at, 'since', b.since)
    FROM (
      SELECT p.employee_no, p.card, m.account,
        count(*) FILTER (WHERE (r.punched_at AT TIME ZONE 'Asia/Taipei')::date < p.hire_date) AS before,
        count(*) FILTER (WHERE (r.punched_at AT TIME ZONE 'Asia/Taipei')::date >= p.hire_date) AS since,
        min(r.punched_at) AS first_at,
        max(r.punched_at) FILTER (WHERE (r.punched_at AT TIME ZONE 'Asia/Taipei')::date < p.hire_date) AS last_before_at
      FROM mapped AS m
      JOIN person AS p ON p.employee_id = m.employee_id
      JOIN hr.raw_punch AS r ON r.punch_device_id = m.device_id AND r.device_user_no = m.account
      WHERE p.employment <> 'resigned' AND p.hire_date >= (now() AT TIME ZONE 'Asia/Taipei')::date - 90
      GROUP BY p.employee_no, p.card, m.account
    ) AS b
    WHERE b.before > 0

    -- A resigned employee's account still on a device list.
    UNION ALL
    SELECT 13, p.employee_no || ' ' || lpad(m.account, 24, '0'),
      jsonb_build_object('check', 'resigned_listed', 'level', 'action', 'employee', p.card, 'account', m.account,
        'devices', jsonb_agg(m.device_id ORDER BY m.device_id))
    FROM mapped AS m
    JOIN listed AS l ON l.device_id = m.device_id AND l.account = m.account
    JOIN person AS p ON p.employee_id = m.employee_id
    WHERE p.employment = 'resigned'
    GROUP BY p.employee_no, p.card, m.account

    -- Punches of the last 60 days after a resignation date.
    UNION ALL
    SELECT 14, p.employee_no || ' ' || lpad(m.account, 24, '0'),
      jsonb_build_object('check', 'after_resign', 'level', 'action', 'employee', p.card, 'account', m.account,
        'count', count(*), 'lastAt', max(r.punched_at))
    FROM mapped AS m
    JOIN person AS p ON p.employee_id = m.employee_id
    JOIN hr.raw_punch AS r ON r.punch_device_id = m.device_id AND r.device_user_no = m.account
    WHERE p.employment = 'resigned' AND (r.punched_at AT TIME ZONE 'Asia/Taipei')::date > p.resign_date
      AND r.punched_at >= now() - interval '60 days'
    GROUP BY p.employee_no, p.card, m.account
  )
  SELECT jsonb_build_object(
    'checkedAt', now(),
    'devices', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.device_id, 'name', d.name, 'lastSeenAt', d.last_seen_at,
          'usersSyncedAt', d.users_synced_at, 'recordCount', d.record_count, 'savedCount', d.saved,
          'userCount', d.user_count, 'listedCount', (SELECT count(*) FROM listed AS l WHERE l.device_id = d.device_id),
          'clockOffset', d.clock_offset_seconds) ORDER BY d.device_id)
      FROM device AS d), '[]'::jsonb),
    -- The four-digit account after the highest one starting with 9 that a device list, a mapping or a punch has ever
    -- used, as accounts are numbered today: 9001 before any is used, none once 9999 is taken.
    'suggestedAccount', (
      SELECT (coalesce(max(u.account::integer), 9000) + 1)::text FROM used AS u
      HAVING coalesce(max(u.account::integer), 9000) < 9999),
    'findings', coalesce((SELECT jsonb_agg(f.item ORDER BY f.position, f.sort) FROM finding AS f), '[]'::jsonb)
  )
$$;

CREATE FUNCTION hr.admin_punch_roster_check(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;
  RETURN hr.punch_roster_findings();
END;
$$;

REVOKE ALL ON FUNCTION hr.punch_name_key(text), hr.punch_roster_findings(), hr.admin_punch_roster_check(bytea)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.punch_name_key(text),hr.punch_roster_findings(),'
      'hr.admin_punch_roster_check(bytea) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.admin_punch_roster_check(bytea) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
