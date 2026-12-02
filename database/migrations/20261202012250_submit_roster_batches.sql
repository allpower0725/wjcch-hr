SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE UNIQUE INDEX uq_roster_version_editable_draft
  ON hr.roster_version(department_id,month_start) WHERE status='draft';
CREATE UNIQUE INDEX uq_roster_version_submitted
  ON hr.roster_version(department_id,month_start) WHERE status='submitted';
DROP INDEX hr.uq_roster_version_open;

CREATE FUNCTION hr.roster_copy_version_days(p_source bigint,p_target bigint,p_omit integer[])
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $$
  WITH copied AS (
    INSERT INTO hr.roster_day(version_id,employee_id,work_date,day_kind,shift_code,note)
    SELECT p_target,employee_id,work_date,day_kind,shift_code,note FROM hr.roster_day
    WHERE version_id=p_source AND NOT employee_id=ANY(p_omit)
    ON CONFLICT (version_id,employee_id,work_date) DO NOTHING
    RETURNING roster_day_id,employee_id,work_date
  )
  INSERT INTO hr.roster_shift_segment(roster_day_id,segment_no,starts_at,ends_at)
  SELECT c.roster_day_id,s.segment_no,s.starts_at,s.ends_at FROM copied AS c
  JOIN hr.roster_day AS d USING(employee_id,work_date)
  JOIN hr.roster_shift_segment AS s ON s.roster_day_id=d.roster_day_id
  WHERE d.version_id=p_source
$$;

CREATE FUNCTION hr.roster_unit_carry_effective(p_version bigint)
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT hr.roster_copy_version_days(prior.version_id,p_version,ARRAY(
    SELECT DISTINCT d.employee_id FROM hr.roster_day AS d WHERE d.version_id=p_version
  ))
  FROM hr.roster_version AS candidate
  JOIN hr.roster_version AS prior USING(department_id,month_start)
  WHERE candidate.version_id=p_version AND prior.status='effective'
$$;

CREATE FUNCTION hr.roster_workspace_draft(p_unit integer,p_month date,p_people jsonb)
RETURNS TABLE(revision integer,days jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH versions AS (
    SELECT v.version_id,v.month_start,v.status FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.status IN ('draft','submitted','effective')
      AND v.month_start BETWEEN (p_month-interval '1 month')::date AND (p_month+interval '1 month')::date
  ), selected AS (
    SELECT DISTINCT ON (v.month_start,d.employee_id) v.version_id,d.employee_id
    FROM versions AS v JOIN hr.roster_day AS d USING(version_id)
    JOIN jsonb_array_elements(p_people) AS p(person) ON d.employee_id=(p.person->>'employeeId')::integer
    ORDER BY v.month_start,d.employee_id,CASE v.status WHEN 'effective' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END
  )
  SELECT coalesce((SELECT v.revision FROM hr.roster_version AS v
    WHERE v.department_id=p_unit AND v.month_start=p_month AND v.status='draft'),0),
    coalesce((SELECT jsonb_agg(d.day ORDER BY d.day->>'date',s.employee_id)
      FROM selected AS s
      CROSS JOIN LATERAL jsonb_array_elements(hr.roster_member_snapshot(s.version_id,s.employee_id)) AS d(day)
      WHERE (d.day->>'date')::date>=p_month-7 AND (d.day->>'date')::date<(p_month+interval '1 month')::date+7),'[]')
$$;

CREATE OR REPLACE FUNCTION hr.admin_switch_draft(p_actor integer,p_unit integer,p_month date,p_hospital_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('revision',d.revision,'days',d.days,'shifts',hr.roster_shift_options())
  FROM (SELECT hr.admin_switch_workspace(p_actor,p_unit,p_hospital_only) AS workspace) AS s
  CROSS JOIN LATERAL hr.roster_workspace_draft(p_unit,p_month,s.workspace->'people') AS d
  WHERE (s.workspace->>'selectedUnitId')::integer=p_unit
$$;

-- This authenticated wrapper is provisioned separately on the Vercel database.
DO $pilot$
BEGIN
  IF to_regprocedure('hr.roster_web_pilot_draft_read(bytea,integer,date)') IS NOT NULL THEN
    EXECUTE $function$
      CREATE OR REPLACE FUNCTION hr.roster_web_pilot_draft_read(p_hash bytea,p_unit_id integer,p_month date)
      RETURNS TABLE(revision integer,days jsonb)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $body$
        SELECT d.* FROM hr.roster_web_pilot_workspace(p_hash,p_unit_id) AS s
        CROSS JOIN LATERAL hr.roster_workspace_draft(p_unit_id,p_month,s.people) AS d
        WHERE s."selectedUnitId"=p_unit_id AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
          AND extract(day FROM p_month)=1
      $body$
    $function$;
  END IF;
END
$pilot$;


CREATE OR REPLACE FUNCTION hr.roster_draft_save_impl(
  p_viewer_id integer, p_unit_id integer, p_employee_id integer, p_month date,
  p_revision integer, p_dates date[], p_kind text, p_starts integer[], p_ends integer[],
  p_code text, p_note text, p_legacy boolean
)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  draft_id bigint;
  draft_revision integer;
  conflict_date date;
  invalid constant jsonb := jsonb_build_object('status', 422, 'error', '請檢查日期、班別、備註及時段起訖。');
  stale constant jsonb := jsonb_build_object('status', 409, 'error', '這個月的草稿已更新。請重新載入班表，再核對要儲存的日期。');
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month) <> 1 OR p_revision IS NULL OR p_revision < 0
    OR p_dates IS NULL OR cardinality(p_dates) NOT BETWEEN 1 AND 31
    OR cardinality(p_dates) <> (SELECT count(DISTINCT day) FROM unnest(p_dates) AS day)
    OR EXISTS (SELECT 1 FROM unnest(p_dates) AS day WHERE day < p_month OR day >= p_month + interval '1 month')
    OR p_starts IS NULL OR p_ends IS NULL OR cardinality(p_starts) <> cardinality(p_ends)
    OR (p_kind IS NOT NULL AND p_kind NOT IN ('work', 'off'))
    OR (p_kind IS DISTINCT FROM 'work' AND cardinality(p_starts) <> 0)
    OR (p_kind IS NULL AND (p_code IS NOT NULL OR p_note IS NOT NULL))
    OR (p_kind IS NOT NULL AND NOT p_legacy AND p_code IS NULL)
    OR (p_code IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr.roster_shift_type WHERE code = p_code AND kind = p_kind
    ))
    OR char_length(p_note) > 100
  THEN
    RETURN invalid;
  END IF;

  IF p_kind = 'work' AND (
    cardinality(p_starts) NOT BETWEEN 1 AND 1440
    OR EXISTS (
      SELECT 1
      FROM unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      WHERE first_minute IS NULL OR last_minute IS NULL
        OR first_minute < 0 OR last_minute > 2879 OR first_minute >= last_minute
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT first_minute, lag(last_minute) OVER (ORDER BY first_minute) AS previous_end
        FROM unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      ) AS ordered WHERE first_minute < previous_end
    )
  ) THEN
    RETURN invalid;
  END IF;

  -- Serialize saves across unit and month boundaries for the same employee.
  PERFORM pg_advisory_xact_lock(8291, p_employee_id);
  SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
  WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
  FOR UPDATE;
  IF coalesce(draft_revision, 0) <> p_revision OR draft_revision = 2147483647 THEN RETURN stale; END IF;

  IF p_legacy AND EXISTS (
    SELECT 1 FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id
      AND work_date = ANY(p_dates) AND (shift_code IS NOT NULL OR note IS NOT NULL)
  ) THEN
    RETURN jsonb_build_object('status', 409, 'error', '請重新載入新版班表，再修改已登記的班次。');
  END IF;

  IF p_kind = 'work' THEN
    WITH proposed AS MATERIALIZED (
      SELECT day, paid.period
      FROM unnest(p_dates) AS day
      CROSS JOIN unnest(p_starts, p_ends) AS part(first_minute, last_minute)
      CROSS JOIN LATERAL unnest(hr.roster_paid_ranges(p_code, day,
        (day::timestamp + first_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei',
        (day::timestamp + last_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei'
      )) AS paid(period)
    ), proposed_conflict AS (
      SELECT following.day
      FROM (
        SELECT day, lower(period) AS starts_at, lag(upper(period)) OVER (ORDER BY period) AS previous_end
        FROM proposed
      ) AS following
      WHERE starts_at < previous_end
    )
    SELECT candidate.day INTO conflict_date
    FROM (
      SELECT day FROM proposed_conflict
      UNION ALL
      SELECT d.work_date
      FROM hr.roster_day AS d
      JOIN hr.roster_shift_segment AS s USING (roster_day_id)
      JOIN hr.roster_version AS v USING (version_id)
      WHERE d.employee_id = p_employee_id AND v.status = 'draft'
        AND d.work_date BETWEEN (SELECT min(day) - 1 FROM unnest(p_dates) AS day)
          AND (SELECT max(day) + 1 FROM unnest(p_dates) AS day)
        AND NOT (d.version_id IS NOT DISTINCT FROM draft_id AND d.work_date = ANY(p_dates))
        AND EXISTS (SELECT 1 FROM proposed WHERE
          hr.roster_paid_ranges(d.shift_code, d.work_date, s.starts_at, s.ends_at) && proposed.period)
    ) AS candidate ORDER BY candidate.day LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object('status', 409, 'error', '時段與 ' || to_char(conflict_date, 'YYYY-MM-DD') || ' 的班次重疊。');
    END IF;
  END IF;

  IF draft_id IS NULL THEN
    IF p_kind IS NULL THEN RETURN jsonb_build_object('revision', 0); END IF;
    INSERT INTO hr.roster_version (department_id,month_start,version_no,updated_by_employee_id)
    SELECT p_unit_id,p_month,coalesce(max(version_no),0)+1,p_viewer_id
    FROM hr.roster_version WHERE department_id=p_unit_id AND month_start=p_month
    ON CONFLICT DO NOTHING;

    SELECT v.version_id, v.revision INTO draft_id, draft_revision FROM hr.roster_version AS v
    WHERE v.department_id = p_unit_id AND v.month_start = p_month AND v.status = 'draft'
    FOR UPDATE;
    IF NOT FOUND OR draft_revision <> p_revision THEN RETURN stale; END IF;
  END IF;

  DELETE FROM hr.roster_day WHERE version_id = draft_id AND employee_id = p_employee_id AND work_date = ANY(p_dates);
  IF p_kind IS NOT NULL THEN
    WITH added AS (
      INSERT INTO hr.roster_day (version_id, employee_id, work_date, day_kind, shift_code, note)
      SELECT draft_id, p_employee_id, day, p_kind, p_code, nullif(btrim(p_note), '')
      FROM unnest(p_dates) AS day
      RETURNING roster_day_id, work_date
    )
    INSERT INTO hr.roster_shift_segment (roster_day_id, segment_no, starts_at, ends_at)
    SELECT d.roster_day_id, row_number() OVER (PARTITION BY d.work_date ORDER BY part.first_minute),
      (d.work_date::timestamp + part.first_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei',
      (d.work_date::timestamp + part.last_minute * interval '1 minute') AT TIME ZONE 'Asia/Taipei'
    FROM added AS d CROSS JOIN unnest(p_starts, p_ends) AS part(first_minute, last_minute);
  END IF;
  UPDATE hr.roster_version
  SET revision = draft_revision + 1, updated_by_employee_id = p_viewer_id
  WHERE version_id = draft_id;
  RETURN jsonb_build_object('revision', draft_revision + 1);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_draft_save(
  p_viewer_id integer,p_unit_id integer,p_employee_id integer,p_month date,
  p_revision integer,p_dates date[],p_kind text,p_starts integer[],p_ends integer[],p_code text,p_note text,p_legacy boolean
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF p_month IS NULL OR p_month NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01'
    OR extract(day FROM p_month)<>1 THEN
    RETURN hr.roster_approval_error(422,'請檢查日期、班別、備註及時段起訖。');
  END IF;

  -- Use the same lock order as approval dispatch and draft saves across adjacent months.
  PERFORM pg_advisory_xact_lock_shared(8292,1);
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_member_can_write(p_viewer_id,p_unit_id,p_employee_id) THEN
    RETURN hr.roster_approval_error(403,'只能編輯自己或直屬單位成員的班表。');
  END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_member_submission AS s
    WHERE s.department_id=p_unit_id AND s.month_start=p_month AND s.employee_id=p_employee_id AND s.status='submitted'
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出，請重新載入。'); END IF;
  IF EXISTS (
    SELECT 1 FROM hr.roster_version AS v JOIN hr.roster_day AS d USING(version_id)
    WHERE v.department_id=p_unit_id AND v.month_start=p_month AND v.status IN ('submitted','effective')
      AND d.employee_id=p_employee_id
  ) THEN RETURN hr.roster_approval_error(409,'這位人員的班表已送出或生效，請重新載入。'); END IF;

  RETURN hr.roster_draft_save_impl(p_viewer_id,p_unit_id,p_employee_id,p_month,p_revision,p_dates,p_kind,p_starts,p_ends,p_code,p_note,p_legacy);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_open_draft(p_version bigint,p_actor integer,p_copy boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v hr.roster_version%ROWTYPE;
  new_version bigint;
BEGIN
  SELECT * INTO STRICT v FROM hr.roster_version WHERE version_id=p_version;
  INSERT INTO hr.roster_version (department_id,month_start,version_no,updated_by_employee_id)
    SELECT v.department_id,v.month_start,max(version_no)+1,p_actor
    FROM hr.roster_version WHERE department_id=v.department_id AND month_start=v.month_start
    ON CONFLICT (department_id,month_start) WHERE status='draft' DO UPDATE
      SET revision=hr.roster_version.revision+1,updated_by_employee_id=p_actor
    RETURNING version_id INTO new_version;
  IF p_copy THEN
    PERFORM hr.roster_copy_version_days(p_version,new_version,'{}');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_member_is_aggregated(p_submission bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_case_member AS m
    JOIN hr.roster_approval_case AS c USING(case_id)
    JOIN hr.roster_version AS v USING(version_id)
    WHERE m.submission_id=p_submission AND v.status IN ('submitted','effective','superseded')
  )
$$;

CREATE OR REPLACE FUNCTION hr.roster_packet_member_steps(p_unit integer,p_submission bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE lineage AS (
    SELECT a.case_id,v.department_id
    FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
    JOIN hr.roster_version AS v USING(version_id)
    WHERE link.submission_id=p_submission AND v.status IN ('submitted','effective','superseded')
    UNION
    SELECT a.case_id,v.department_id FROM lineage AS child
    JOIN hr.roster_approval_dependency AS dep ON dep.child_case_id=child.case_id
    JOIN hr.roster_approval_case AS a ON a.case_id=dep.parent_case_id
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.status IN ('submitted','effective','superseded')
  ), route AS (
    SELECT p.depth,p.department_id,d.name
    FROM hr.roster_approval_path(p_unit) AS p JOIN hr.department AS d USING(department_id)
    WHERE p.department_id=1 OR EXISTS(SELECT 1 FROM hr.approval_active_assignments() AS m WHERE m.department_id=p.department_id)
      OR EXISTS(SELECT 1 FROM lineage AS l JOIN hr.roster_approval_step AS s USING(case_id)
        WHERE p.department_id=ANY(s.department_ids))
  ), actual AS (
    SELECT DISTINCT ON (r.depth) r.depth,s.employee_id,s.status,s.action,s.department_ids
    FROM route AS r CROSS JOIN lineage AS l
    JOIN hr.roster_approval_step AS s ON s.case_id=l.case_id AND r.department_id=ANY(s.department_ids)
    ORDER BY r.depth,(r.department_id=l.department_id) DESC,l.case_id DESC,s.position
  ), result AS (
    SELECT r.depth,coalesce(a.employee_id,m.employee_id) AS employee_id,
      coalesce(a.status,'waiting') AS status,
      coalesce(a.action,CASE WHEN r.department_id=1 AND EXISTS(SELECT 1 FROM route WHERE department_id<>1)
        THEN 'decide' ELSE 'approve' END) AS action,
      coalesce(a.department_ids,ARRAY[r.department_id]) AS department_ids,
      coalesce(m.role,(SELECT assignment.role FROM hr.approval_active_assignments() AS assignment
        WHERE assignment.department_id=r.department_id AND assignment.employee_id=a.employee_id LIMIT 1)) AS role
    FROM route AS r
    LEFT JOIN actual AS a USING(depth)
    LEFT JOIN LATERAL hr.roster_packet_manager(r.department_id) AS m ON a.depth IS NULL
    WHERE NOT (r.department_id<>1 AND coalesce(1=ANY(a.department_ids),false))
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('position',ordered.position,'employee',e.name,'title',j.name,
    'action',ordered.action,'status',ordered.status,'departmentIds',ordered.department_ids,
    'roles',CASE WHEN ordered.role IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(ordered.role) END,
    'units',(SELECT jsonb_agg(d.name ORDER BY unit.ordinality)
      FROM unnest(ordered.department_ids) WITH ORDINALITY AS unit(id,ordinality) JOIN hr.department AS d ON d.department_id=unit.id)
  ) ORDER BY ordered.position),'[]')
  FROM (SELECT result.*,row_number() OVER(ORDER BY depth) AS position FROM result) AS ordered
  LEFT JOIN hr.employee AS e USING(employee_id) LEFT JOIN hr.job_title AS j USING(job_title_id)
$$;

CREATE OR REPLACE FUNCTION hr.roster_packet_members(p_unit integer,p_month date,p_direct_only boolean)
RETURNS TABLE(employee_id integer,department_id integer,name text,submission_id bigint,version_id bigint,status text,reason text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.employee_id,e.department_id,e.name::text,
    CASE WHEN m.status IN ('submitted','returned') THEN m.submission_id END,
    v.version_id,
    CASE WHEN v.status='effective' THEN 'effective'
         WHEN v.status='submitted' OR m.status='submitted' THEN 'submitted'
         WHEN m.status='returned' THEN 'returned' ELSE 'draft' END,
    (SELECT ev.reason FROM hr.roster_member_submission_event AS ev
      WHERE ev.submission_id=m.submission_id AND ev.action='return' ORDER BY ev.event_id DESC LIMIT 1)
  FROM hr.employee AS e JOIN hr.department AS d USING(department_id)
  LEFT JOIN LATERAL (
    SELECT s.submission_id,s.status FROM hr.roster_member_submission AS s
    WHERE s.department_id=e.department_id AND s.month_start=p_month AND s.employee_id=e.employee_id
    ORDER BY (s.status='submitted') DESC,s.submission_id DESC LIMIT 1
  ) AS m ON true
  LEFT JOIN LATERAL (
    SELECT rv.version_id,rv.status FROM hr.roster_version AS rv
    WHERE rv.department_id=e.department_id AND rv.month_start=p_month AND rv.status IN ('draft','submitted','effective')
      AND EXISTS(SELECT 1 FROM hr.roster_day AS day WHERE day.version_id=rv.version_id AND day.employee_id=e.employee_id)
    ORDER BY CASE rv.status WHEN 'effective' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END LIMIT 1
  ) AS v ON true
  WHERE d.is_active AND e.employment_status='active' AND CASE WHEN p_direct_only THEN e.department_id=p_unit ELSE hr.roster_packet_owner(e.department_id,0)=p_unit END
$$;

CREATE FUNCTION hr.roster_unit_batch(p_unit integer,p_month date)
RETURNS TABLE(employee_id integer,submission_id bigint)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT m.employee_id,m.submission_id FROM hr.roster_packet_members(p_unit,p_month,true) AS m
  JOIN hr.roster_version AS v ON v.version_id=m.version_id AND v.status='draft'
  JOIN hr.roster_member_submission AS s ON s.submission_id=m.submission_id AND s.status='submitted'
  WHERE NOT hr.roster_member_is_aggregated(m.submission_id)
    AND hr.roster_member_snapshot(v.version_id,m.employee_id)=s.snapshot
$$;


CREATE OR REPLACE FUNCTION hr.roster_member_states(p_actor integer,p_unit integer,p_month date,p_due_day integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH visibility AS (
    SELECT hr.has_system_admin_grant(p_actor) OR EXISTS (
      SELECT 1 FROM hr.roster_approval_path(p_unit) AS p
      JOIN hr.roster_approval_managers() AS m USING (department_id) WHERE m.employee_id=p_actor
    ) AS view_all
    WHERE hr.roster_approval_scope(p_actor,p_unit)
      AND p_month BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' AND extract(day FROM p_month)=1
      AND p_due_day BETWEEN 1 AND 31
  ), actions AS (
    SELECT m.*,v.status AS version_status,hr.roster_member_can_write(p_actor,p_unit,m.employee_id) AS can_write
    FROM visibility
    CROSS JOIN hr.roster_packet_members(p_unit,p_month,true) AS m
    LEFT JOIN hr.roster_version AS v USING(version_id)
    WHERE visibility.view_all OR m.employee_id=p_actor
  )
  SELECT coalesce(jsonb_object_agg(a.employee_id::text,jsonb_strip_nulls(jsonb_build_object(
    'status',a.status,
    'canEdit',a.can_write AND a.status IN ('draft','returned'),
    'canSubmit',a.can_write AND a.status IN ('draft','returned'),
    'canWithdraw',a.can_write AND a.status='submitted' AND a.version_status IS NOT DISTINCT FROM 'draft'
      AND a.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(a.submission_id),
    'submissionId',a.submission_id::text,
    'reason',CASE WHEN a.status='returned' THEN a.reason END
  ))),'{}'::jsonb) FROM actions AS a
$$;

CREATE OR REPLACE FUNCTION hr.roster_unit_stage(p_actor integer,p_unit integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH members AS (
    SELECT * FROM hr.roster_packet_members(p_unit,p_month,true)
  ), progress AS (
    SELECT count(*) AS total,count(*) FILTER (WHERE status IN ('submitted','effective')) AS received FROM members
  ), batch AS (
    SELECT count(*) AS available,md5(string_agg(submission_id::text,',' ORDER BY submission_id)) AS batch_key
    FROM hr.roster_unit_batch(p_unit,p_month)
  ), latest_case AS (
    SELECT a.case_id,v.status FROM hr.roster_approval_case AS a
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.department_id=p_unit AND v.month_start=p_month
    ORDER BY (v.status='submitted') DESC,v.version_no DESC LIMIT 1
  ), route AS (
    SELECT owner.department_id, r.lower_steps, r.hospital_person,
      CASE WHEN owner.department_id=1 OR r.reason IS NOT DISTINCT FROM r.hospital_reason
        THEN NULL ELSE r.reason END AS reason
    FROM (SELECT hr.roster_packet_owner(p_unit,0) AS department_id) AS owner
    CROSS JOIN LATERAL hr.approval_resolve_route(p_unit,p_actor,owner.department_id,'roster') AS r
  ), stage AS (
    SELECT latest_case.*,progress.*,batch.*,route.hospital_person,
      route.department_id<>1 AND jsonb_array_length(route.lower_steps)=0 AS needs_choice,
      CASE
        WHEN latest_case.status='submitted' THEN '目前有一批簽核中，結案後可再送出。'
        WHEN NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN '須由此單位的有效承接主管送出。'
        WHEN route.reason IS NOT NULL THEN route.reason
        WHEN batch.available=0 AND NOT EXISTS(SELECT 1 FROM hr.roster_version
          WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN '目前沒有可送出的個人班表。'
      END AS reason
    FROM progress CROSS JOIN batch CROSS JOIN route LEFT JOIN latest_case ON true
  ), result AS (
    SELECT *,available>0 AND reason IS NULL AS can_submit
    FROM stage
  )
  SELECT jsonb_build_object('unitId',p_unit,'caseId',case_id::text,'total',total,'received',received,
    'status',CASE WHEN status='submitted' THEN status WHEN can_submit THEN 'ready'
      WHEN status='returned' OR EXISTS(SELECT 1 FROM members WHERE status='returned') THEN 'returned'
      WHEN EXISTS(SELECT 1 FROM hr.roster_version
        WHERE department_id=p_unit AND month_start=p_month AND status='effective') THEN 'effective'
      ELSE 'draft' END,
    'canSubmit',can_submit,'batchSize',available,'batchKey',CASE WHEN can_submit THEN batch_key END,
    'needsHospitalAction',coalesce(needs_choice,false),'reason',reason,
    'hospitalRecipient',CASE WHEN can_submit AND needs_choice THEN (
      SELECT jsonb_build_object('employee',e.name,'title',j.name)
      FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
      WHERE e.employee_id=hospital_person
    ) END)
  FROM result
$$;

CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text,p_batch_key text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v bigint;
  remaining_version bigint;
  batch_employees integer[];
  batch_submissions bigint[];
  new_case bigint;
  owner integer;
  sender_role text;
  route record;
  stage jsonb;
  position integer:=1;
  choice text;
  blocked text;
  combined boolean;
  issue text;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_unit_can_submit(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出目前由本人承接的單位班表。');
  END IF;
  stage:=hr.roster_unit_stage(p_actor,p_unit,p_month);
  IF NOT (stage->>'canSubmit')::boolean THEN
    RETURN hr.roster_approval_error(409,coalesce(stage->>'reason','目前沒有可送出的個人班表。'));
  END IF;
  IF p_batch_key IS NOT NULL AND p_batch_key IS DISTINCT FROM stage->>'batchKey' THEN
    RETURN hr.roster_approval_error(409,'這批可送出的班表已變更，請重新載入後確認。');
  END IF;
  owner:=hr.roster_packet_owner(p_unit,0);
  SELECT m.role INTO sender_role FROM hr.approval_active_assignments() AS m
    WHERE m.department_id=owner AND m.employee_id=p_actor
    ORDER BY (m.role='head') DESC,m.manager_id LIMIT 1;
  SELECT * INTO STRICT route FROM hr.approval_resolve_route(p_unit,p_actor,owner,'roster');
  IF (stage->>'needsHospitalAction')::boolean THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    choice:=p_hospital_action;
  ELSIF p_hospital_action IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,'院級處理方式由院級前一位簽核人決定。');
  ELSE
    choice:=CASE WHEN owner=1 THEN 'approve' ELSE 'decide' END;
  END IF;
  IF owner=1 THEN
    route.hospital_person:=p_actor;
    route.hospital_role:=sender_role;
  ELSIF choice='approve' AND route.hospital_person IS NULL THEN
    blocked:=route.hospital_reason;
  END IF;
  combined:=owner<>1 AND choice='approve' AND route.hospital_person IS NOT DISTINCT FROM p_actor;

  SELECT version_id INTO v FROM hr.roster_version
    WHERE department_id=p_unit AND month_start=p_month AND status='draft' FOR UPDATE;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(409,'此單位的班表草稿已變更。'); END IF;
  SELECT array_agg(employee_id),array_agg(submission_id)
    INTO batch_employees,batch_submissions FROM hr.roster_unit_batch(p_unit,p_month);
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked,'unit')
    RETURNING case_id INTO new_case;
  INSERT INTO hr.roster_approval_case_member(case_id,submission_id)
    SELECT new_case,unnest(batch_submissions);
  UPDATE hr.roster_version SET status='submitted' WHERE version_id=v;
  IF EXISTS(SELECT 1 FROM hr.roster_day WHERE version_id=v AND NOT employee_id=ANY(batch_employees)) THEN
    INSERT INTO hr.roster_version(department_id,month_start,version_no,revision,updated_by_employee_id)
      SELECT p_unit,p_month,max(version_no)+1,(SELECT revision+1 FROM hr.roster_version WHERE version_id=v),p_actor
      FROM hr.roster_version WHERE department_id=p_unit AND month_start=p_month
      RETURNING version_id INTO remaining_version;
    UPDATE hr.roster_day SET version_id=remaining_version WHERE version_id=v AND NOT employee_id=ANY(batch_employees);
  END IF;

  INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(new_case,p_actor,'submit');
  IF owner<>1 AND NOT combined THEN
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
      SELECT new_case,1,p_actor,array_agg(p.department_id ORDER BY p.depth),'approve','approved'
      FROM hr.roster_approval_path(p_unit) AS p JOIN hr.approval_active_assignments() AS m USING(department_id)
      WHERE p.department_id<>1 AND m.employee_id=p_actor;
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,1,p_actor,'approve');
    position:=2;
  END IF;
  IF owner<>1 THEN
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
      SELECT new_case,position+s.ordinality-1,(s.step->>'employee_id')::integer,
        ARRAY(SELECT x::integer FROM jsonb_array_elements_text(s.step->'department_ids') AS x),'approve','waiting'
      FROM jsonb_array_elements(route.lower_steps) WITH ORDINALITY AS s(step,ordinality);
    position:=position+jsonb_array_length(route.lower_steps);
  END IF;
  INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,hospital_role,action,status)
    VALUES(new_case,position,route.hospital_person,
      CASE WHEN combined THEN ARRAY[1,owner] ELSE ARRAY[1] END,route.hospital_role,choice,
      CASE WHEN combined THEN 'approved' ELSE 'waiting' END);
  IF combined THEN
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES(new_case,position,p_actor,'approve');
  END IF;
  issue:=hr.roster_packet_issue(new_case);
  IF issue IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='P7042',MESSAGE=issue; END IF;
  IF choice='notify' OR combined THEN PERFORM hr.roster_packet_finish(p_actor,new_case); END IF;
  RETURN jsonb_build_object('caseId',new_case::text,'effective',choice='notify' OR combined);
EXCEPTION WHEN SQLSTATE 'P7042' THEN
  RETURN hr.roster_approval_error(422,SQLERRM);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_unit_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text)
RETURNS jsonb LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT hr.roster_unit_submit(p_actor,p_unit,p_month,p_due_day,p_hospital_action,NULL)
$$;


CREATE OR REPLACE FUNCTION hr.roster_packet_finish(p_actor integer,p_case bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  terminal hr.roster_approval_step%ROWTYPE;
  versions bigint[];
  completed timestamptz:=statement_timestamp();
BEGIN
  SELECT array_agg(v.version_id) INTO versions FROM hr.roster_packet_versions(p_case,true) AS v;
  PERFORM hr.roster_unit_carry_effective(a.version_id)
  FROM hr.roster_approval_case AS a WHERE a.case_id=p_case AND a.workflow_mode='unit';
  UPDATE hr.roster_version AS old SET status='superseded'
  WHERE old.status='effective' AND EXISTS(
    SELECT 1 FROM hr.roster_version AS n WHERE n.version_id=ANY(versions)
      AND n.department_id=old.department_id AND n.month_start=old.month_start
  );
  UPDATE hr.roster_version SET status='effective',effective_at=completed
    WHERE version_id=ANY(versions) AND status='submitted';
  INSERT INTO hr.roster_approval_event(case_id,actor_id,action)
    SELECT p.case_id,p_actor,'effective' FROM hr.roster_packet_tree(p_case,true) AS p;

  SELECT * INTO terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='notify' AND 1=ANY(department_ids);
  IF FOUND THEN
    IF hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
      UPDATE hr.roster_approval_step SET status='notified' WHERE case_id=p_case AND position=terminal.position;
      INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action)
        VALUES(p_case,terminal.position,p_actor,'notify');
    ELSE
      UPDATE hr.roster_approval_case SET block_reason='院級知會待處理，班表已生效。' WHERE case_id=p_case;
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_review(
  p_actor integer,p_case bigint,p_action text,p_position integer,p_reason text,p_hospital_action text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
  v hr.roster_version%ROWTYPE;
  step hr.roster_approval_step%ROWTYPE;
  terminal hr.roster_approval_step%ROWTYPE;
  needs_choice boolean;
  combined boolean:=false;
  last_approval boolean;
  problem text;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到班表簽核案件。'); END IF;
  SELECT * INTO v FROM hr.roster_version WHERE version_id=a.version_id FOR UPDATE;
  IF v.status <> 'submitted' THEN RETURN hr.roster_approval_error(409,'案件已處理，請重新載入。'); END IF;
  IF p_action='withdraw' THEN
    IF NOT hr.roster_approval_can_withdraw(p_actor,p_case) THEN
      RETURN hr.roster_approval_error(409,'案件已有簽核動作、上層引用，或目前身分不可取回。');
    END IF;
    UPDATE hr.roster_version SET status='withdrawn' WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,true);
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES (p_case,p_actor,'withdraw');
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;

  SELECT * INTO step FROM hr.roster_approval_step
  WHERE case_id=p_case AND action='approve' AND status='waiting' ORDER BY position LIMIT 1;
  IF NOT FOUND OR step.position IS DISTINCT FROM p_position THEN
    RETURN hr.roster_approval_error(409,'目前簽核關卡已變更。');
  END IF;
  IF step.employee_id IS DISTINCT FROM p_actor OR NOT hr.roster_approval_step_active(step.employee_id,step.department_ids,step.hospital_role) THEN
    RETURN hr.roster_approval_error(403,'目前身分不可執行此關簽核。');
  END IF;
  IF a.block_reason IS NOT NULL THEN RETURN hr.roster_approval_error(409,a.block_reason); END IF;
  IF p_action IN ('return','reject') THEN
    IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422,'請填寫處理原因，最多 500 字。');
    END IF;
    UPDATE hr.roster_approval_step SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END
      WHERE case_id=p_case AND position=step.position;
    UPDATE hr.roster_version SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'rejected' END WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,p_action='return');
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason) VALUES(p_case,step.position,p_actor,p_action,p_reason);
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action IS DISTINCT FROM 'approve' THEN
    RETURN hr.roster_approval_error(400,'請檢查班表簽核動作。');
  END IF;

  IF EXISTS (
    SELECT 1 FROM hr.roster_approval_dependency AS d
    JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id JOIN hr.roster_version AS cv USING(version_id)
    WHERE d.parent_case_id=p_case AND cv.status NOT IN ('submitted','effective')
  ) THEN RETURN hr.roster_approval_error(409,'下層班表已退回或失效，請退回本案並重新送出。'); END IF;

  needs_choice:=hr.roster_approval_needs_hospital_action(p_case,step.position);
  IF needs_choice THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
    SELECT * INTO STRICT terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='decide';
    combined:=p_hospital_action='approve' AND terminal.employee_id IS NOT DISTINCT FROM p_actor;
    IF combined AND NOT hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
      RETURN hr.roster_approval_error(409,'院級承接指派已失效，請由管理者處理。');
    END IF;
    last_approval:=p_hospital_action='notify' OR combined;
  ELSE
    IF p_hospital_action IS NOT NULL THEN
      RETURN hr.roster_approval_error(422,'院級動作由院級前一關於核准時決定。');
    END IF;
    last_approval:=NOT EXISTS (SELECT 1 FROM hr.roster_approval_step WHERE case_id=p_case
      AND action IN ('approve','decide') AND status='waiting' AND position>step.position);
  END IF;

  IF last_approval THEN
    IF EXISTS (
      SELECT 1 FROM hr.roster_approval_dependency AS d JOIN hr.roster_approval_case AS c ON c.case_id=d.child_case_id
      JOIN hr.roster_version AS cv USING(version_id) WHERE d.parent_case_id=p_case AND cv.status<>'effective'
    ) THEN RETURN hr.roster_approval_error(409,'下層班表尚待生效，請完成下層簽核後再處理。'); END IF;
    problem:=hr.roster_approval_version_issue(v.version_id);
    IF problem IS NOT NULL THEN RETURN hr.roster_approval_error(422,problem); END IF;
  END IF;

  UPDATE hr.roster_approval_step SET status='approved' WHERE case_id=p_case AND position=step.position;
  IF needs_choice THEN
    UPDATE hr.roster_approval_step SET action=p_hospital_action,
      status=CASE WHEN combined THEN 'approved' ELSE status END,
      department_ids=CASE WHEN combined THEN department_ids || step.department_ids ELSE department_ids END
    WHERE case_id=p_case AND position=terminal.position;
    IF p_hospital_action='approve' AND terminal.employee_id IS NULL THEN
      UPDATE hr.roster_approval_case SET block_reason='院級簽核人待分派，已列入管理者待處理。' WHERE case_id=p_case;
    END IF;
  END IF;
  INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason)
    VALUES (p_case,CASE WHEN combined THEN terminal.position ELSE step.position END,p_actor,'approve',p_reason);

  IF last_approval THEN
    IF a.workflow_mode='unit' THEN PERFORM hr.roster_unit_carry_effective(v.version_id); END IF;
    UPDATE hr.roster_version SET status='superseded' WHERE department_id=v.department_id AND month_start=v.month_start AND status='effective';
    UPDATE hr.roster_version SET status='effective',effective_at=statement_timestamp() WHERE version_id=v.version_id;
    INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(p_case,p_actor,'effective');
    SELECT * INTO terminal FROM hr.roster_approval_step WHERE case_id=p_case AND action='notify';
    IF FOUND THEN
      IF hr.roster_approval_step_active(terminal.employee_id,terminal.department_ids,terminal.hospital_role) THEN
        UPDATE hr.roster_approval_step SET status='notified' WHERE case_id=p_case AND position=terminal.position;
        INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action) VALUES (p_case,terminal.position,p_actor,'notify');
      ELSE
        UPDATE hr.roster_approval_case SET block_reason='院級知會待處理，班表已生效。' WHERE case_id=p_case;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('caseId',p_case::text,'effective',last_approval);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_detail(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  detail jsonb:=hr.roster_approval_detail_before_packets(p_actor,p_case);
BEGIN
  IF detail?'error' OR NOT EXISTS(
    SELECT 1 FROM hr.roster_approval_case WHERE case_id=p_case AND workflow_mode IN ('aggregate','unit')
  ) THEN RETURN detail; END IF;
  RETURN detail || hr.roster_approval_card(p_actor,p_case) || jsonb_build_object(
    'days',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',m.submission_id::text||'/'||(day->>'date'),'employee',e.name,
        'date',day->>'date','shift',coalesce(t.name,CASE WHEN day->>'kind'='work' THEN '自訂工時' ELSE '休息日' END),
        'note',day->>'note','times',coalesce((
          SELECT jsonb_agg(jsonb_build_array(
            to_char((day->>'date')::date+coalesce((s->>'startNextDay')::boolean,false)::integer,'MM/DD')||' '||(s->>'start'),
            to_char((day->>'date')::date+coalesce((s->>'endNextDay')::boolean,false)::integer,'MM/DD')||' '||(s->>'end')
          ) ORDER BY segments.ordinality)
          FROM jsonb_array_elements(day->'segments') WITH ORDINALITY AS segments(s,ordinality)
        ),'[]')) ORDER BY day->>'date',e.employee_no)
      FROM hr.roster_packet_tree(p_case,true) AS p JOIN hr.roster_approval_case_member AS link USING(case_id)
      JOIN hr.roster_member_submission AS m USING(submission_id) JOIN hr.employee AS e USING(employee_id)
      CROSS JOIN LATERAL jsonb_array_elements(m.snapshot) AS day
      LEFT JOIN hr.roster_shift_type AS t ON t.code=day->>'code'
    ),'[]')
  );
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_list(p_actor integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH inbox AS (
    SELECT a.case_id,v.status,a.submitted_at FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE v.month_start=p_month AND (hr.roster_review_notice(p_actor,a.case_id) OR EXISTS (
      SELECT 1 FROM hr.roster_review_pending(p_actor,p_month) AS p WHERE p.case_id=a.case_id
    )) ORDER BY (v.status='submitted') DESC,a.submitted_at DESC,a.case_id DESC LIMIT 100
  )
  SELECT jsonb_build_object('canOpen',hr.roster_review_access(p_actor),'units',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',u.unit_id,'name',u.unit,'label',u.label,
      'status',CASE WHEN u.case_id IS NOT NULL THEN 'submitted'
        WHEN u.stage_id IS NULL AND progress.body->>'status'<>'submitted'
          AND (progress.body->>'batchSize')::integer>0 THEN 'awaitingUnit'
        ELSE progress.body->>'status' END,
      'received',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'received')::integer END,
      'batchSize',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'batchSize')::integer END,
      'total',CASE WHEN u.case_id IS NOT NULL THEN captured.total ELSE (progress.body->>'total')::integer END)
      ORDER BY u.sort_order,u.unit,u.unit_id)
    FROM hr.roster_review_units(p_actor,p_month) AS u
    LEFT JOIN LATERAL (SELECT hr.roster_unit_stage(p_actor,u.unit_id,p_month) AS body) AS progress ON u.case_id IS NULL
    LEFT JOIN LATERAL (
      SELECT count(DISTINCT m.employee_id)::integer AS total FROM hr.roster_packet_tree(u.case_id,true) AS p
      JOIN hr.roster_approval_case_member AS link USING(case_id) JOIN hr.roster_member_submission AS m USING(submission_id)
      WHERE m.department_id=u.unit_id
    ) AS captured ON u.case_id IS NOT NULL
  ),'[]'),'cards',coalesce((
    SELECT jsonb_agg(hr.roster_approval_card(p_actor,i.case_id)||jsonb_build_object('sourceUnits',coalesce((
      SELECT jsonb_agg(d.name ORDER BY d.sort_order,d.department_id) FROM hr.roster_review_case_units(i.case_id) AS u
      JOIN hr.department AS d ON d.department_id=u.unit_id
    ),'[]')) ORDER BY (i.status='submitted') DESC,i.submitted_at DESC,i.case_id DESC) FROM inbox AS i
  ),'[]'))
$$;

CREATE OR REPLACE FUNCTION hr.roster_review_month(p_actor integer,p_unit integer,p_month date,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  selected record;
  stage jsonb;
  members jsonb;
  days jsonb;
  source_case bigint;
  case_status text;
  legacy_version bigint;
  unit_case boolean:=false;
BEGIN
  IF p_case IS NULL THEN
    SELECT * INTO selected FROM hr.roster_review_units(p_actor,p_month) AS u WHERE u.unit_id=p_unit;
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到目前可簽核的單位。'); END IF;
    source_case:=selected.case_id;
    IF selected.stage_id IS NOT NULL THEN stage:=hr.roster_unit_stage(p_actor,p_unit,p_month); END IF;
  ELSE
    SELECT d.department_id AS unit_id,d.name::text AS unit,hr.roster_review_unit_label(d.department_id) AS label,
      NULL::integer AS stage_id INTO selected
    FROM hr.department AS d JOIN hr.roster_review_case_units(p_case) AS u ON u.unit_id=d.department_id
    JOIN hr.roster_approval_case AS a ON a.case_id=p_case JOIN hr.roster_version AS v USING(version_id)
    WHERE d.department_id=p_unit AND v.month_start=p_month AND hr.roster_review_case_access(p_actor,p_case);
    IF NOT FOUND THEN RETURN hr.roster_approval_error(404,'找不到這筆案件的單位班表。'); END IF;
    source_case:=p_case;
  END IF;

  IF source_case IS NOT NULL THEN
    SELECT v.status,CASE WHEN a.workflow_mode='legacy' THEN v.version_id END,a.workflow_mode='unit'
    INTO case_status,legacy_version,unit_case
    FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id) WHERE a.case_id=source_case;
  END IF;

  WITH frozen AS (
    SELECT DISTINCT ON (m.employee_id) m.employee_id,m.snapshot
    FROM hr.roster_packet_tree(source_case,true) AS tree JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id)
    WHERE m.department_id=p_unit ORDER BY m.employee_id,m.submission_id DESC
  ), roster AS (
    SELECT e.employee_id,e.employee_no,e.name,j.name AS title,m.submission_id,
      CASE WHEN source_case IS NULL THEN m.status
        WHEN f.snapshot IS NULL AND legacy_version IS NULL THEN 'draft'
        WHEN case_status IN ('effective','superseded') THEN 'effective'
        WHEN case_status='returned' THEN 'returned' ELSE 'submitted' END AS status,
      CASE WHEN source_case IS NULL THEN hr.roster_member_snapshot(m.version_id,e.employee_id)
        ELSE coalesce(f.snapshot,hr.roster_member_snapshot(legacy_version,e.employee_id)) END AS snapshot
    FROM hr.employee AS e LEFT JOIN hr.job_title AS j USING(job_title_id)
    LEFT JOIN frozen AS f USING(employee_id)
    LEFT JOIN hr.roster_packet_members(p_unit,p_month,true) AS m ON source_case IS NULL AND m.employee_id=e.employee_id
    WHERE m.employee_id IS NOT NULL OR f.employee_id IS NOT NULL
      OR (source_case IS NOT NULL AND NOT unit_case AND e.department_id=p_unit AND e.employment_status='active')
      OR EXISTS(SELECT 1 FROM hr.roster_day AS d WHERE d.version_id=legacy_version AND d.employee_id=e.employee_id)
  )
  SELECT coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'employeeId',r.employee_id,'employeeNo',r.employee_no,'name',r.name,'jobTitle',r.title,'status',r.status,
    'returnSubmissionId',CASE WHEN r.status='submitted' AND r.submission_id IS NOT NULL AND NOT hr.roster_member_is_aggregated(r.submission_id)
      AND selected.stage_id IS NOT NULL AND hr.roster_unit_can_submit(p_actor,p_unit) THEN r.submission_id::text END
  )) ORDER BY r.employee_no,r.employee_id) FROM roster AS r),'[]'),
  coalesce((SELECT jsonb_agg(day ORDER BY day->>'date',r.employee_id)
    FROM roster AS r CROSS JOIN LATERAL jsonb_array_elements(r.snapshot) AS day),'[]') INTO members,days;

  RETURN jsonb_build_object('unit',jsonb_build_object('id',selected.unit_id,'name',selected.unit,'label',selected.label),
    'people',members,'days',days,'shifts',hr.roster_shift_options(),'stage',stage,'caseId',source_case::text,
    'assignedCaseId',CASE WHEN p_case IS NULL AND selected.stage_id IS NULL THEN selected.case_id::text END);
END;
$$;

CREATE OR REPLACE FUNCTION hr.roster_approval_request(p_actor integer,p_request jsonb,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  operation text:=p_request->>'action';
  unit_id integer;
  month_start date;
  approval_id bigint;
  submission_id bigint;
  reason text:=nullif(btrim(p_request->>'reason'),'');
  hospital_action text:=p_request->>'hospitalAction';
BEGIN
  IF p_actor IS NULL THEN RETURN hr.roster_approval_error(401,'請重新登入。'); END IF;
  IF p_due_day IS NULL OR p_due_day NOT BETWEEN 1 AND 31 THEN RETURN hr.roster_approval_error(503,'班表截止日設定有誤。'); END IF;
  IF NOT EXISTS(SELECT 1 FROM hr.employee WHERE employee_id=p_actor AND employment_status='active') THEN
    RETURN hr.roster_approval_error(403,'目前身分無法處理班表簽核。');
  END IF;
  IF operation='reviewAccess' THEN RETURN jsonb_build_object('canOpen',hr.roster_review_access(p_actor)); END IF;
  IF operation='reviewCase' THEN RETURN hr.roster_review_case(p_actor,(p_request->>'caseId')::bigint); END IF;
  IF operation IN ('state','memberSubmit','aggregate','preview','previewActors','reviewMonth') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','memberSubmit','aggregate','queue','reviewUnits','reviewMonth') THEN
    IF operation='queue' AND p_request->>'month' IS NULL THEN
      month_start:=date_trunc('month',statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
    ELSE
      IF coalesce(p_request->>'month','') !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
        RETURN hr.roster_approval_error(400,'請檢查班表月份。');
      END IF;
      month_start:=((p_request->>'month')||'-01')::date;
    END IF;
    IF month_start NOT BETWEEN DATE '1000-01-01' AND DATE '9999-12-01' THEN
      RETURN hr.roster_approval_error(400,'請檢查班表月份。');
    END IF;
  END IF;
  IF operation IN ('detail','withdraw','approve','return','reject') THEN approval_id:=(p_request->>'caseId')::bigint; END IF;
  IF operation IN ('memberWithdraw','returnMember') THEN submission_id:=(p_request->>'submissionId')::bigint; END IF;
  IF operation='reviewUnits' THEN RETURN hr.roster_review_list(p_actor,month_start); END IF;
  IF operation='reviewMonth' THEN
    RETURN hr.roster_review_month(p_actor,unit_id,month_start,(p_request->>'caseId')::bigint);
  END IF;
  IF operation='state' THEN RETURN hr.roster_packet_state(p_actor,unit_id,month_start,p_due_day); END IF;
  IF operation='queue' THEN RETURN hr.roster_packet_queue(p_actor,month_start); END IF;
  IF operation='detail' THEN RETURN hr.roster_approval_detail(p_actor,approval_id); END IF;
  IF operation IN ('preview','previewActors') THEN
    IF NOT hr.has_system_admin_grant(p_actor) THEN RETURN hr.roster_approval_error(403,'目前身分不可預覽簽核流程。'); END IF;
    IF operation='previewActors' THEN
      RETURN jsonb_build_object('actors',coalesce((
        SELECT jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'title',i.title,'role',i.role,
          'departmentId',i.department_id,'department',i.department) ORDER BY i.name,i.id,i.department_id NULLS FIRST)
        FROM hr.approval_preview_actors(unit_id) AS i),'[]'));
    END IF;
    RETURN hr.approval_preview(unit_id,(p_request->>'initiatorId')::integer,(p_request->>'initiatorDepartmentId')::integer);
  END IF;
  IF operation='submit' THEN RETURN hr.roster_approval_error(409,'請先送出個人班表，再逐層彙整。'); END IF;
  IF operation='policy' THEN RETURN hr.roster_approval_error(409,'院級承接人由有效指派判定，處理方式由前一層決定。'); END IF;

  PERFORM pg_advisory_xact_lock(8292,1);
  IF operation='memberSubmit' THEN
    RETURN hr.roster_member_submit(p_actor,unit_id,(p_request->>'employeeId')::integer,month_start,
      (p_request->>'revision')::integer,p_due_day);
  END IF;
  IF operation='memberWithdraw' THEN RETURN hr.roster_member_withdraw(p_actor,submission_id); END IF;
  IF operation='aggregate' THEN
    IF p_request->>'scope' IS DISTINCT FROM 'unit' THEN
      RETURN hr.roster_approval_error(409,'班表已改為逐單位簽核，請重新整理。');
    END IF;
    RETURN hr.roster_unit_submit(p_actor,unit_id,month_start,p_due_day,hospital_action,p_request->>'batchKey');
  END IF;
  IF operation='returnMember' THEN RETURN hr.roster_packet_return_member(p_actor,submission_id,reason); END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='aggregate') THEN
      RETURN hr.roster_packet_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='unit') THEN
      RETURN hr.roster_unit_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$$;

REVOKE ALL ON FUNCTION hr.roster_copy_version_days(bigint,bigint,integer[]),
  hr.roster_unit_carry_effective(bigint),hr.roster_workspace_draft(integer,date,jsonb),
  hr.roster_unit_batch(integer,date),hr.roster_unit_submit(integer,integer,date,integer,text,text) FROM PUBLIC;

RESET ROLE;
