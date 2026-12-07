SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- LINE profile pictures: the web server takes the picture URL from a LINE ID token it has verified and records it on
-- the employee's active binding at every sign-in. During a first binding the URL waits on the pending sign-in and
-- moves to the binding when it is confirmed. Only the URL on LINE's image host is kept, never a copy of the image,
-- and revoking the binding clears it.
ALTER TABLE hr.employee_line_binding
  ADD COLUMN picture_url text,
  ADD COLUMN picture_checked_at timestamptz,
  ADD CONSTRAINT employee_line_binding_picture_url_check CHECK (
    char_length(picture_url) <= 530 AND picture_url ~ '^https://profile\.line-scdn\.net/[A-Za-z0-9._~/-]+$'
    AND position('..' IN picture_url) = 0
  ),
  ADD CONSTRAINT employee_line_binding_picture_checked_check CHECK (picture_url IS NULL OR picture_checked_at IS NOT NULL),
  ADD CONSTRAINT employee_line_binding_picture_revoked_check CHECK (
    revoked_at IS NULL OR (picture_url IS NULL AND picture_checked_at IS NULL)
  );

ALTER TABLE hr.line_login_session
  ADD COLUMN picture_url text,
  ADD CONSTRAINT line_login_session_picture_url_check CHECK (
    char_length(picture_url) <= 530 AND picture_url ~ '^https://profile\.line-scdn\.net/[A-Za-z0-9._~/-]+$'
    AND position('..' IN picture_url) = 0
  ),
  ADD CONSTRAINT line_login_session_picture_pending_check CHECK (binding_id IS NULL OR picture_url IS NULL);

COMMENT ON COLUMN hr.employee_line_binding.picture_url IS 'LINE 大頭照網址（profile.line-scdn.net），每次 LINE 登入更新，解除綁定時清除';
COMMENT ON COLUMN hr.employee_line_binding.picture_checked_at IS '最近一次以 LINE 登入更新大頭照網址的時間';
COMMENT ON COLUMN hr.line_login_session.picture_url IS '首次綁定進行中暫存的 LINE 大頭照網址，完成綁定時移到綁定';

-- Unchanged except that the new binding takes the picture recorded on the pending sign-in.
CREATE OR REPLACE FUNCTION hr.confirm_line_binding(p_pending_hash bytea, p_login_hash bytea)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_session hr.line_login_session%ROWTYPE;
  v_window hr.line_binding_window%ROWTYPE;
  v_binding_id uuid;
  v_employment_status text;
  v_now timestamptz;
BEGIN
  SELECT s.* INTO v_session FROM hr.line_login_session AS s
  WHERE s.token_hash = p_pending_hash AND s.binding_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'expired';
  END IF;

  SELECT w.* INTO v_window FROM hr.line_binding_window AS w
  WHERE w.provider_id = v_session.pending_provider_id AND w.line_user_id = v_session.pending_line_user_id
    AND w.started_at = v_session.pending_window_started_at FOR UPDATE;
  IF NOT FOUND OR v_window.expires_at <= clock_timestamp() THEN
    RETURN 'expired';
  END IF;
  IF v_window.failure_count = 5 THEN
    RETURN 'locked';
  END IF;
  IF v_session.matched_employee_id IS NULL THEN
    RETURN 'match_required';
  END IF;

  -- Serialize competing confirmations for the same employee and recheck current employment.
  SELECT e.employment_status INTO STRICT v_employment_status FROM hr.employee AS e
  WHERE e.employee_id = v_session.matched_employee_id FOR NO KEY UPDATE;
  v_now := clock_timestamp();
  IF v_window.expires_at <= v_now THEN
    RETURN 'expired';
  END IF;
  IF v_employment_status NOT IN ('active', 'on_leave') THEN
    RETURN 'ineligible';
  END IF;

  INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id, bound_at, picture_url, picture_checked_at)
  VALUES (v_session.matched_employee_id, v_window.provider_id, v_window.line_user_id, v_now,
    v_session.picture_url, CASE WHEN v_session.picture_url IS NOT NULL THEN v_now END)
  ON CONFLICT DO NOTHING RETURNING binding_id INTO v_binding_id;
  IF v_binding_id IS NULL THEN
    RETURN 'binding_conflict';
  END IF;

  -- Insert before deleting the pending row so a distinct token hash is required.
  INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id)
  VALUES (p_login_hash, v_now, v_now + interval '4 hours', v_binding_id);
  DELETE FROM hr.line_login_session WHERE token_hash = p_pending_hash;
  RETURN 'authenticated';
END;
$$;

-- Call only with a picture URL taken from a verified LINE ID token; NULL means the LINE account has no picture.
-- A signed-in session updates its active binding, a pending one keeps the URL until the binding is confirmed.
-- Returns false, changing nothing, for a URL outside LINE's image host or a sign-in that is unknown or expired.
CREATE FUNCTION hr.record_line_picture(p_hash bytea, p_picture text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_picture IS NOT NULL AND NOT (
    char_length(p_picture) <= 530 AND p_picture ~ '^https://profile\.line-scdn\.net/[A-Za-z0-9._~/-]+$'
    AND position('..' IN p_picture) = 0
  ) THEN
    RETURN false;
  END IF;

  UPDATE hr.employee_line_binding AS b
  SET picture_url = p_picture, picture_checked_at = v_now
  FROM hr.line_login_session AS s
  WHERE s.token_hash = p_hash AND s.binding_id = b.binding_id AND s.expires_at > v_now AND b.revoked_at IS NULL;
  IF FOUND THEN
    RETURN true;
  END IF;

  UPDATE hr.line_login_session AS s SET picture_url = p_picture
  WHERE s.token_hash = p_hash AND s.binding_id IS NULL AND s.expires_at > v_now;
  RETURN FOUND;
END;
$$;

-- The cloud web role may record pictures only for sign-ins through the production LINE channel.
CREATE FUNCTION hr.line_web_pilot_picture(p_hash bytea, p_picture text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM hr.line_login_session AS s
  LEFT JOIN hr.employee_line_binding AS b ON b.binding_id = s.binding_id
  WHERE s.token_hash = p_hash AND coalesce(s.pending_provider_id, b.provider_id) = '2005826039';
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN hr.record_line_picture(p_hash, p_picture);
END;
$$;

CREATE FUNCTION hr.line_binding_clear_picture()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.picture_url := NULL;
    NEW.picture_checked_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_employee_line_binding_clear_picture
BEFORE UPDATE OF revoked_at ON hr.employee_line_binding
FOR EACH ROW EXECUTE FUNCTION hr.line_binding_clear_picture();

REVOKE ALL ON FUNCTION hr.record_line_picture(bytea, text), hr.line_web_pilot_picture(bytea, text),
  hr.line_binding_clear_picture()
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.record_line_picture(bytea, text), hr.line_web_pilot_picture(bytea, text), '
      'hr.line_binding_clear_picture() FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.line_web_pilot_picture(bytea, text) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
