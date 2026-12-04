-- Read-only fingerprint of every roster day's code, preset version and resolved times.
-- Run before and after a shift type migration; the three values must match.
SELECT count(DISTINCT d.roster_day_id) AS days,
  count(DISTINCT d.roster_day_id) FILTER (WHERE d.shift_code IS NOT NULL) AS coded_days,
  md5(coalesce(string_agg(concat_ws('|', d.roster_day_id, d.shift_code, d.shift_type_version_id, d.day_kind,
    s.segment_no, s.starts_at, s.ends_at), ',' ORDER BY d.roster_day_id, s.segment_no), '')) AS times_md5
FROM hr.roster_day AS d
LEFT JOIN LATERAL hr.roster_day_segments(d) AS s ON true;
