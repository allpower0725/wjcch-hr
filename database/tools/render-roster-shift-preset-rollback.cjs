const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const migrations = join(__dirname, '../migrations');
const previousFunctions = [
  ['20261127150000_add_roster_shift_types.sql', 'roster_shift_options'],
  ['20261202012250_submit_roster_batches.sql', 'roster_copy_version_days'],
  ['20261202012250_submit_roster_batches.sql', 'roster_draft_save_impl'],
  ['20261130130000_add_roster_member_submissions.sql', 'roster_member_snapshot'],
  ['20261130130000_add_roster_member_submissions.sql', 'roster_member_submit'],
  ['20261127183000_add_roster_approvals.sql', 'roster_approval_version_issue'],
  ['20261130120000_rework_roster_approval_routes.sql', 'roster_approval_detail', 'roster_approval_detail_before_packets'],
].map(([file, originalName, deployedName = originalName]) => {
  const source = readFileSync(join(migrations, file), 'utf8').replaceAll('\r\n', '\n');
  const pattern = new RegExp(`^CREATE (?:OR REPLACE )?FUNCTION hr\\.${originalName}\\([\\s\\S]*?^\\$\\$;`, 'm');
  const definition = source.match(pattern)?.[0];
  if (!definition) throw new Error(`Missing previous definition of ${originalName}`);
  return definition.replace(/^CREATE (?:OR REPLACE )?FUNCTION \S+?\(/, `CREATE OR REPLACE FUNCTION hr.${deployedName}(`);
});

process.stdout.write(`SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(8292,1);

INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
SELECT s.roster_day_id,s.segment_no,s.starts_at,s.ends_at
FROM hr.roster_day AS d CROSS JOIN LATERAL hr.roster_day_segments(d) AS s
WHERE d.shift_type_version_id IS NOT NULL;

${previousFunctions.join('\n\n')}

DROP TRIGGER roster_protect_shift_type_segments ON hr.roster_shift_type_segment;
DROP TRIGGER roster_protect_shift_type_version ON hr.roster_shift_type_version;
DROP FUNCTION hr.roster_protect_shift_type_segments(),hr.roster_protect_shift_type_version(),
  hr.roster_publish_shift_type_version(text,integer[],integer[]),hr.roster_day_segments(hr.roster_day),
  hr.roster_preset_segments(bigint,date);

DELETE FROM hr.roster_shift_type_segment AS s USING hr.roster_shift_type AS t
WHERE s.shift_code=t.code AND s.shift_type_version_id IS DISTINCT FROM t.active_version_id;

ALTER TABLE hr.roster_shift_type_segment
  DROP CONSTRAINT roster_shift_type_segment_pkey,
  DROP COLUMN shift_type_version_id,
  ADD CONSTRAINT roster_shift_type_segment_pkey PRIMARY KEY (shift_code,segment_no),
  ADD CONSTRAINT roster_shift_type_segment_shift_code_fkey FOREIGN KEY (shift_code) REFERENCES hr.roster_shift_type(code);
ALTER TABLE hr.roster_day DROP COLUMN shift_type_version_id;
ALTER TABLE hr.roster_shift_type DROP COLUMN active_version_id;
DROP TABLE hr.roster_shift_type_version;
RESET ROLE;
`);
