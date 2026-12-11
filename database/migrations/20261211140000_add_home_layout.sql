SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 首頁排序: each employee keeps their own order of the service cards on 工作台首頁, one row per section. It follows
-- the actual sign-in, never an administrator's identity switch. The web page decides which cards someone may see; a
-- saved order only ranks them, so a code that is no longer shown is ignored and a newly shown card goes last.
CREATE TABLE hr.home_layout (
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE CASCADE,
  section text NOT NULL CHECK (section IN ('personal', 'management')),
  slugs text[] NOT NULL CHECK (cardinality(slugs) BETWEEN 1 AND 30 AND array_position(slugs, NULL) IS NULL),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (employee_id, section)
);
ALTER TABLE hr.home_layout ENABLE ROW LEVEL SECURITY;

-- { layout: { personal?: [...], management?: [...] } } for the person signed in; 401 without a valid sign-in.
CREATE FUNCTION hr.my_home_layout(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  RETURN jsonb_build_object('layout', coalesce((
    SELECT jsonb_object_agg(l.section, to_jsonb(l.slugs)) FROM hr.home_layout AS l WHERE l.employee_id = viewer
  ), '{}'::jsonb));
END;
$$;

-- Saves one section's order for the person signed in: 1 to 30 distinct feature codes, each lower-case letters and
-- digits joined by "/" or "-", at most 64 characters. Returns { saved: true }, 401 or 422. Saving the same order
-- again writes nothing.
CREATE FUNCTION hr.my_home_layout_save(p_login bytea, p_section text, p_slugs text[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  IF p_section IS NULL OR p_section NOT IN ('personal', 'management')
    OR p_slugs IS NULL OR cardinality(p_slugs) NOT BETWEEN 1 AND 30 OR array_position(p_slugs, NULL) IS NOT NULL
    OR EXISTS (SELECT 1 FROM unnest(p_slugs) AS s(slug)
               WHERE char_length(s.slug) > 64 OR s.slug !~ '^[a-z0-9]+([/-][a-z0-9]+)*$')
    OR (SELECT count(DISTINCT s.slug) FROM unnest(p_slugs) AS s(slug)) <> cardinality(p_slugs) THEN
    RETURN jsonb_build_object('status', 422, 'error', '首頁順序的格式有誤。');
  END IF;

  INSERT INTO hr.home_layout AS l(employee_id, section, slugs) VALUES (viewer, p_section, p_slugs)
  ON CONFLICT (employee_id, section) DO UPDATE SET slugs = excluded.slugs, updated_at = statement_timestamp()
    WHERE l.slugs IS DISTINCT FROM excluded.slugs;
  RETURN jsonb_build_object('saved', true);
END;
$$;

DO $permissions$
DECLARE
  target text;
  principal name;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'TABLE hr.home_layout',
    'FUNCTION hr.my_home_layout(bytea)',
    'FUNCTION hr.my_home_layout_save(bytea, text, text[])'
  ] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', target, principal);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_home_layout(bytea), hr.my_home_layout_save(bytea, text, text[]) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
