SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 閒置登出: a sign-in ends after 30 minutes without the person contacting the server; its 4-hour limit stays.
-- * hr.line_login_session.last_contact_at holds the latest contact. Sign-ins open now start counting from here.
-- * hr.line_login_identity, which every function asks who is signed in, no longer answers for an idle sign-in.
-- * hr.login_contact records a contact and hr.login_time_left tells how long is left without recording one.
-- Deploy the web version that calls hr.login_contact within 30 minutes, or people at work are signed out.

ALTER TABLE hr.line_login_session ADD COLUMN last_contact_at timestamptz NOT NULL DEFAULT statement_timestamp();
COMMENT ON COLUMN hr.line_login_session.last_contact_at IS '最近一次由使用者操作和伺服器聯繫的時間，超過 30 分鐘即視為登出';

CREATE OR REPLACE FUNCTION hr.line_login_identity(p_token_hash bytea)
RETURNS TABLE (employee_id integer, employee_no varchar(10))
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.employee_id, e.employee_no
  FROM hr.line_login_session AS s
  JOIN hr.employee_line_binding AS b USING (binding_id)
  JOIN hr.employee AS e USING (employee_id)
  WHERE s.token_hash = p_token_hash AND s.expires_at > statement_timestamp()
    AND s.last_contact_at > statement_timestamp() - interval '30 minutes'
    AND b.revoked_at IS NULL AND e.employment_status IN ('active', 'on_leave');
$$;

-- False when the sign-in is over: a late contact never brings it back.
CREATE FUNCTION hr.login_contact(p_login bytea)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH contact AS (
    UPDATE hr.line_login_session AS s SET last_contact_at = statement_timestamp()
    WHERE s.token_hash = p_login AND EXISTS (SELECT 1 FROM hr.line_login_identity(p_login))
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM contact);
$$;

-- Whole seconds until the sign-in ends for being idle, and at its 4-hour limit. No row when it is over.
CREATE FUNCTION hr.login_time_left(p_login bytea)
RETURNS TABLE (employee_no text, idle_seconds integer, session_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT i.employee_no::text,
    ceil(extract(epoch FROM s.last_contact_at + interval '30 minutes' - statement_timestamp()))::integer,
    ceil(extract(epoch FROM s.expires_at - statement_timestamp()))::integer
  FROM hr.line_login_identity(p_login) AS i
  JOIN hr.line_login_session AS s ON s.token_hash = p_login;
$$;

DO $permissions$
DECLARE
  target text;
  principal text;
BEGIN
  FOREACH target IN ARRAY ARRAY['hr.login_contact(bytea)', 'hr.login_time_left(bytea)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, principal);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO hr_web_pilot', target);
    END IF;
  END LOOP;
END;
$permissions$;

RESET ROLE;
