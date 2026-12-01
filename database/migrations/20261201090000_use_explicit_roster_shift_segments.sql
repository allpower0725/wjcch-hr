SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

SELECT pg_advisory_xact_lock(8292,1);

DO $legacy_guard$
BEGIN
  IF EXISTS (
    SELECT 1 FROM hr.roster_day AS d JOIN hr.roster_shift_segment AS s USING(roster_day_id)
    WHERE d.shift_code='A' AND hr.roster_paid_ranges('A',d.work_date,s.starts_at,s.ends_at)
      IS DISTINCT FROM tstzmultirange(tstzrange(s.starts_at,s.ends_at))
  ) OR EXISTS (
    SELECT 1 FROM hr.roster_member_submission AS m
    CROSS JOIN LATERAL jsonb_array_elements(m.snapshot) AS d(day)
    CROSS JOIN LATERAL jsonb_array_elements(d.day->'segments') AS s(segment)
    CROSS JOIN LATERAL (
      SELECT (d.day->>'date')::date AS work_date,
        (((d.day->>'date')::date + (s.segment->>'startNextDay')::boolean::integer)
          + (s.segment->>'start')::time) AT TIME ZONE 'Asia/Taipei' AS starts_at,
        (((d.day->>'date')::date + (s.segment->>'endNextDay')::boolean::integer)
          + (s.segment->>'end')::time) AT TIME ZONE 'Asia/Taipei' AS ends_at
      WHERE d.day->>'code'='A'
    ) AS old_segment
    WHERE hr.roster_paid_ranges('A',old_segment.work_date,old_segment.starts_at,old_segment.ends_at)
      IS DISTINCT FROM tstzmultirange(tstzrange(old_segment.starts_at,old_segment.ends_at))
  ) THEN
    RAISE EXCEPTION 'Resolve affected A shift records before enabling explicit roster segments';
  END IF;
END;
$legacy_guard$;

DELETE FROM hr.roster_shift_type_segment WHERE shift_code='A';
INSERT INTO hr.roster_shift_type_segment(shift_code,segment_no,start_minute,end_minute)
VALUES ('A',1,480,720),('A',2,780,1020);

CREATE OR REPLACE FUNCTION hr.roster_paid_ranges(p_code text,p_date date,p_start timestamptz,p_end timestamptz)
RETURNS tstzmultirange LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT tstzmultirange(tstzrange(p_start,p_end))
$$;

RESET ROLE;
