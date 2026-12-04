-- Undo seed-unit-shift-types-2026-12.sql. Run in one transaction as the database owner.
-- Imported shift types that no roster day uses are deleted with their versions; the ones already
-- scheduled are deactivated so those days keep their names and times. Units then fall back to the
-- default list unless an administrator added other shift types for them.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

DO $unseed$
DECLARE
  imported bigint[];
  unused bigint[];
BEGIN
  SELECT coalesce(array_agg(t.shift_type_id), '{}') INTO imported
  FROM hr.roster_shift_type AS t JOIN hr.department AS d ON d.department_id=t.department_id
  JOIN (VALUES
    ('病房組','D'),('病房組','E'),('病房組','N'),('病房組','D8'),('病房組','N8'),
    ('護理安養組','D8'),('護理安養組','N8'),
    ('門診組','A'),('門診組','D'),('門診組','B'),('門診組','C'),('門診組','PM'),('門診組','AM'),('門診組','P:6-10'),
    ('呼吸照護組','D'),('呼吸照護組','E'),('呼吸照護組','N'),('呼吸照護組','D8'),('呼吸照護組','N8'),
    ('呼吸照護組','A'),('呼吸照護組','PM'),('呼吸照護組','AM'),('呼吸照護組','B3'),('呼吸照護組','NB'),
    ('小兒組','A'),('小兒組','B'),('小兒組','C'),('小兒組','P:5-9'),('小兒組','AM'),('小兒組','PM'),
    ('放射科','A'),('放射科','B'),('放射科','C'),('放射科','D'),('放射科','E')
  ) AS seed(unit, code) ON seed.unit=d.name AND seed.code=t.code;

  SELECT coalesce(array_agg(id), '{}') INTO unused FROM unnest(imported) AS id
  WHERE NOT EXISTS (SELECT 1 FROM hr.roster_day AS d WHERE d.shift_type_id=id);

  UPDATE hr.roster_shift_type SET is_active=false, revision=revision+1, updated_at=statement_timestamp()
  WHERE shift_type_id=ANY(imported) AND NOT shift_type_id=ANY(unused) AND is_active;

  -- Published versions are immutable; only versions of never-scheduled imported shifts are removed.
  ALTER TABLE hr.roster_shift_type_version DISABLE TRIGGER roster_protect_shift_type_version;
  ALTER TABLE hr.roster_shift_type_segment DISABLE TRIGGER roster_protect_shift_type_segments;
  UPDATE hr.roster_shift_type SET active_version_id=NULL WHERE shift_type_id=ANY(unused);
  DELETE FROM hr.roster_shift_type_segment AS s USING hr.roster_shift_type_version AS v
  WHERE s.shift_type_version_id=v.shift_type_version_id AND v.shift_type_id=ANY(unused);
  DELETE FROM hr.roster_shift_type_version WHERE shift_type_id=ANY(unused);
  DELETE FROM hr.roster_shift_type WHERE shift_type_id=ANY(unused);
  ALTER TABLE hr.roster_shift_type_version ENABLE TRIGGER roster_protect_shift_type_version;
  ALTER TABLE hr.roster_shift_type_segment ENABLE TRIGGER roster_protect_shift_type_segments;
END;
$unseed$;

RESET ROLE;
