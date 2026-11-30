SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

ALTER TABLE hr.roster_approval_case ADD COLUMN workflow_mode text NOT NULL DEFAULT 'legacy'
  CHECK (workflow_mode IN ('legacy','aggregate'));

ALTER TABLE hr.roster_approval_event
  DROP CONSTRAINT roster_approval_event_action_check,
  ADD CONSTRAINT roster_approval_event_action_check
    CHECK (action IN ('submit','withdraw','approve','return','reject','effective','notify','reopen'));

CREATE TABLE hr.roster_approval_case_member (
  case_id bigint NOT NULL REFERENCES hr.roster_approval_case(case_id),
  submission_id bigint NOT NULL REFERENCES hr.roster_member_submission(submission_id),
  PRIMARY KEY (case_id,submission_id)
);
CREATE INDEX ix_roster_approval_case_member_submission
  ON hr.roster_approval_case_member(submission_id);
ALTER TABLE hr.roster_approval_case_member ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION hr.roster_member_is_aggregated(p_submission bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.roster_approval_case_member AS m
    JOIN hr.roster_approval_case AS c USING(case_id)
    JOIN hr.roster_version AS v USING(version_id)
    WHERE m.submission_id=p_submission AND v.status IN ('submitted','effective')
  )
$$;

CREATE FUNCTION hr.roster_packet_owner(p_unit integer,p_offset integer)
RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT p.department_id FROM hr.roster_approval_path(p_unit) AS p
  WHERE p.depth>=p_offset AND (p.department_id=1 OR EXISTS (
    SELECT 1 FROM hr.approval_active_assignments() AS a WHERE a.department_id=p.department_id
  ))
  ORDER BY p.depth LIMIT 1
$$;

CREATE FUNCTION hr.roster_packet_manager(p_unit integer)
RETURNS TABLE(employee_id integer,role text) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT a.employee_id,a.role FROM hr.approval_active_assignments() AS a
  WHERE a.department_id=p_unit AND
    (SELECT count(DISTINCT m.employee_id) FROM hr.approval_active_assignments() AS m
      WHERE m.department_id=p_unit)=1
  ORDER BY (a.role='head') DESC,a.manager_id LIMIT 1
$$;

CREATE FUNCTION hr.roster_packet_can_send(p_actor integer,p_unit integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT ((p_unit IS NOT DISTINCT FROM 1) AND EXISTS(
      SELECT 1 FROM hr.approval_active_assignments() AS a WHERE a.department_id=1 AND a.employee_id=p_actor
    )) OR EXISTS(SELECT 1 FROM hr.roster_packet_manager(p_unit) AS a WHERE a.employee_id=p_actor)
$$;

CREATE FUNCTION hr.roster_packet_members(p_unit integer,p_month date)
RETURNS TABLE(employee_id integer,department_id integer,name text,submission_id bigint,version_id bigint,status text,reason text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.employee_id,e.department_id,e.name::text,
    CASE WHEN m.status='submitted' AND v.version_id IS NOT NULL THEN m.submission_id END,
    v.version_id,
    CASE WHEN v.status='effective' THEN 'effective'
         WHEN m.status='submitted' AND v.version_id IS NOT NULL THEN 'submitted'
         WHEN m.status='returned' THEN 'returned' ELSE 'draft' END,
    (SELECT ev.reason FROM hr.roster_member_submission_event AS ev
      WHERE ev.submission_id=m.submission_id AND ev.action='return' ORDER BY ev.event_id DESC LIMIT 1)
  FROM hr.employee AS e JOIN hr.department AS d USING(department_id)
  LEFT JOIN LATERAL (
    SELECT s.* FROM hr.roster_member_submission AS s
    WHERE s.department_id=e.department_id AND s.month_start=p_month AND s.employee_id=e.employee_id
    ORDER BY (s.status='submitted') DESC,s.submission_id DESC LIMIT 1
  ) AS m ON true
  LEFT JOIN LATERAL (
    SELECT rv.version_id,rv.status FROM hr.roster_version AS rv
    WHERE rv.department_id=e.department_id AND rv.month_start=p_month AND rv.status IN ('draft','submitted','effective')
      AND (m.status IS DISTINCT FROM 'submitted' OR hr.roster_member_snapshot(rv.version_id,e.employee_id)=m.snapshot)
    ORDER BY (rv.status IN ('draft','submitted')) DESC LIMIT 1
  ) AS v ON true
  WHERE d.is_active AND e.employment_status='active' AND hr.roster_packet_owner(e.department_id,0)=p_unit
$$;

CREATE FUNCTION hr.roster_packet_is_captured(p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS(
    SELECT 1 FROM hr.roster_approval_dependency AS dep JOIN hr.roster_approval_case AS a ON a.case_id=dep.parent_case_id
    JOIN hr.roster_version AS v USING(version_id)
    WHERE dep.child_case_id=p_case AND v.status IN ('submitted','effective')
  )
$$;

CREATE FUNCTION hr.roster_packet_can_return(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS(
    SELECT 1 FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    JOIN hr.roster_approval_step AS s USING(case_id)
    WHERE a.case_id=p_case AND a.workflow_mode='aggregate' AND v.status='submitted'
      AND s.action='approve' AND s.status='waiting' AND s.employee_id=p_actor
      AND hr.roster_approval_step_active(s.employee_id,s.department_ids,s.hospital_role)
      AND NOT hr.roster_packet_is_captured(p_case)
  )
$$;

CREATE FUNCTION hr.roster_packet_children(p_actor integer,p_unit integer,p_month date)
RETURNS TABLE(unit_id integer,unit text,status text,case_id bigint,step_position integer,can_return boolean,accepted boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT d.department_id,d.name::text,
    CASE WHEN prev.status IN ('submitted','returned','effective') THEN prev.status ELSE 'draft' END,
    prev.case_id,receiver.position,
    coalesce(receiver.employee_id=p_actor AND hr.roster_packet_can_return(p_actor,prev.case_id),false),
    coalesce(prev.status='submitted' AND receiver.employee_id=p_actor
      AND hr.roster_approval_step_active(receiver.employee_id,receiver.department_ids,receiver.hospital_role)
      AND NOT hr.roster_packet_is_captured(prev.case_id),false)
  FROM hr.department AS d
  LEFT JOIN LATERAL (
    SELECT v.status,a.case_id FROM hr.roster_version AS v JOIN hr.roster_approval_case AS a USING(version_id)
    WHERE v.department_id=d.department_id AND v.month_start=p_month AND a.workflow_mode='aggregate'
    ORDER BY v.version_no DESC LIMIT 1
  ) AS prev ON true
  LEFT JOIN LATERAL (
    SELECT s.position,s.employee_id,s.department_ids,s.hospital_role FROM hr.roster_approval_step AS s
    WHERE s.case_id=prev.case_id AND s.status='waiting' AND s.action='approve' AND p_unit=ANY(s.department_ids)
    ORDER BY s.position LIMIT 1
  ) AS receiver ON true
  WHERE p_unit<>1 AND d.is_active AND d.department_id<>p_unit
    AND hr.roster_packet_owner(d.department_id,0)=d.department_id
    AND hr.roster_packet_owner(d.department_id,1)=p_unit
    AND EXISTS (
      SELECT 1 FROM hr.employee AS e WHERE e.employment_status='active'
        AND EXISTS(SELECT 1 FROM hr.roster_approval_path(e.department_id) AS p WHERE p.department_id=d.department_id)
    )
$$;

CREATE FUNCTION hr.roster_packet_status(p_actor integer,p_unit integer,p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  packet record;
  parent_unit integer;
  responsible boolean;
  blocked text;
  members jsonb;
  children jsonb;
BEGIN
  SELECT v.status,a.case_id INTO packet FROM hr.roster_version AS v JOIN hr.roster_approval_case AS a USING(version_id)
  WHERE v.department_id=p_unit AND v.month_start=p_month
    AND (v.status IN ('submitted','effective') OR a.workflow_mode='aggregate')
  ORDER BY (v.status IN ('submitted','effective')) DESC,v.version_no DESC LIMIT 1;
  parent_unit:=hr.roster_packet_owner(p_unit,1);
  responsible:=hr.roster_packet_can_send(p_actor,p_unit);
  SELECT coalesce(jsonb_agg(jsonb_build_object('employeeId',m.employee_id,'departmentId',m.department_id,'name',m.name,'status',m.status,
    'submissionId',m.submission_id::text,'reason',m.reason,'canReturn',responsible
      AND m.submission_id IS NOT NULL AND m.status='submitted' AND NOT hr.roster_member_is_aggregated(m.submission_id))
    ORDER BY m.name,m.employee_id),'[]')
  INTO members FROM hr.roster_packet_members(p_unit,p_month) AS m;
  SELECT coalesce(jsonb_agg(jsonb_build_object('unitId',c.unit_id,'unit',c.unit,'status',c.status,'caseId',c.case_id::text,
    'position',c.step_position,'canReturn',c.can_return) ORDER BY c.unit,c.unit_id),'[]')
  INTO children FROM hr.roster_packet_children(p_actor,p_unit,p_month) AS c;

  IF packet.status IN ('submitted','effective') THEN blocked:='本層班表已送出或生效。';
  ELSIF NOT responsible THEN blocked:='須由本層有效主管或代理主管送出。';
  ELSIF p_unit<>1 AND NOT EXISTS(SELECT 1 FROM hr.roster_approval_path(p_unit) WHERE department_id=1) THEN
    blocked:='組織路徑未連到院級，請由管理者處理。';
  ELSIF EXISTS(SELECT 1 FROM hr.roster_packet_members(p_unit,p_month) AS m WHERE m.status<>'submitted') THEN
    blocked:='尚有個人班表未送出或待修正。';
  ELSIF EXISTS(SELECT 1 FROM hr.roster_packet_members(p_unit,p_month) AS m
    WHERE hr.roster_member_is_aggregated(m.submission_id)) THEN
    blocked:='已有個人班表納入其他彙整，請核對組織或主管指派。';
  ELSIF EXISTS(SELECT 1 FROM hr.roster_packet_children(p_actor,p_unit,p_month) AS c WHERE NOT c.accepted) THEN
    blocked:='尚有下層班表未送出、待修正或承接人需確認。';
  ELSIF jsonb_array_length(members)+jsonb_array_length(children)=0 THEN
    blocked:='此層沒有可彙整的班表。';
  END IF;
  RETURN jsonb_build_object('unitId',p_unit,'unit',(SELECT name FROM hr.department WHERE department_id=p_unit),
    'month',to_char(p_month,'YYYY-MM'),'status',CASE WHEN packet.status IN ('submitted','effective','returned')
      THEN packet.status ELSE 'draft' END,'caseId',packet.case_id::text,
    'canSubmit',blocked IS NULL,'needsHospitalAction',coalesce(parent_unit=1,false),
    'members',members,'children',children,'reason',blocked);
END;
$$;

CREATE FUNCTION hr.roster_packet_tree(p_case bigint,p_descendants boolean)
RETURNS TABLE(case_id bigint) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE packets AS (
    SELECT c.case_id FROM hr.roster_approval_case AS c WHERE c.case_id=p_case
    UNION
    SELECT d.child_case_id FROM packets AS p JOIN hr.roster_approval_dependency AS d ON d.parent_case_id=p.case_id
    WHERE p_descendants
  )
  SELECT packets.case_id FROM packets
$$;

CREATE FUNCTION hr.roster_packet_versions(p_case bigint,p_descendants boolean)
RETURNS TABLE(version_id bigint) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH packets AS (SELECT p.case_id FROM hr.roster_packet_tree(p_case,p_descendants) AS p)
  SELECT a.version_id FROM packets JOIN hr.roster_approval_case AS a USING(case_id)
  UNION
  SELECT v.version_id FROM packets JOIN hr.roster_approval_case_member AS link USING(case_id)
  JOIN hr.roster_member_submission AS m USING(submission_id)
  JOIN hr.roster_version AS v ON v.department_id=m.department_id AND v.month_start=m.month_start AND v.status='submitted'
$$;

CREATE FUNCTION hr.roster_packet_issue(p_case bigint)
RETURNS text LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  v bigint;
  problem text;
BEGIN
  IF EXISTS(
    SELECT 1 FROM hr.roster_packet_tree(p_case,true) AS p JOIN hr.roster_approval_case_member AS link USING(case_id)
    JOIN hr.roster_member_submission AS m USING(submission_id) JOIN hr.employee AS e USING(employee_id)
    WHERE m.status<>'submitted' OR e.employment_status<>'active' OR e.department_id<>m.department_id
      OR NOT EXISTS(
        SELECT 1 FROM hr.roster_version AS source WHERE source.department_id=m.department_id
          AND source.month_start=m.month_start AND source.status='submitted'
          AND hr.roster_member_snapshot(source.version_id,m.employee_id)=m.snapshot
      )
  ) THEN RETURN '個人班表內容或所屬單位已變更，請退回後重新送出。'; END IF;

  FOR v IN SELECT p.version_id FROM hr.roster_packet_versions(p_case,true) AS p LOOP
    IF EXISTS(SELECT 1 FROM hr.roster_day WHERE version_id=v) THEN
      problem:=hr.roster_approval_version_issue(v);
      IF problem IS NOT NULL THEN RETURN problem; END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE FUNCTION hr.roster_packet_finish(p_actor integer,p_case bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  terminal hr.roster_approval_step%ROWTYPE;
  versions bigint[];
  completed timestamptz:=statement_timestamp();
BEGIN
  SELECT array_agg(v.version_id) INTO versions FROM hr.roster_packet_versions(p_case,true) AS v;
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

CREATE FUNCTION hr.roster_packet_record_child_steps(p_parent bigint,p_unit integer,p_actor integer,p_reopen boolean)
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $$
  WITH changed AS (
    UPDATE hr.roster_approval_step AS s
    SET status=CASE WHEN p_reopen THEN 'waiting' ELSE 'approved' END
    FROM hr.roster_approval_dependency AS dep
    WHERE dep.parent_case_id=p_parent AND dep.child_case_id=s.case_id
      AND p_unit=ANY(s.department_ids) AND s.action='approve'
      AND s.status=CASE WHEN p_reopen THEN 'approved' ELSE 'waiting' END
      AND (p_reopen OR s.employee_id=p_actor)
    RETURNING s.case_id,s.position
  )
  INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason)
  SELECT case_id,position,p_actor,CASE WHEN p_reopen THEN 'reopen' ELSE 'approve' END,
    CASE WHEN p_reopen THEN '上層彙整已取回或退回，恢復待彙整。' ELSE '納入上層彙整。' END FROM changed
$$;

CREATE FUNCTION hr.roster_packet_submit(p_actor integer,p_unit integer,p_month date,p_due_day integer,p_hospital_action text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v bigint;
  new_case bigint;
  parent_unit integer;
  receiver record;
  sender_role text;
  readiness jsonb;
  choice text;
  blocked text;
  combined boolean;
  end_here boolean;
  issue text;
BEGIN
  PERFORM hr.roster_month_workflow_lock(p_month);
  IF NOT hr.roster_packet_can_send(p_actor,p_unit) THEN
    RETURN hr.roster_approval_error(403,'只能送出本人有效指派層級的彙整班表。');
  END IF;
  readiness:=hr.roster_packet_status(p_actor,p_unit,p_month);
  IF NOT coalesce((readiness->>'canSubmit')::boolean,false) THEN
    RETURN hr.roster_approval_error(409,coalesce(readiness->>'reason','本層班表尚無法送出。'));
  END IF;
  parent_unit:=hr.roster_packet_owner(p_unit,1);
  IF parent_unit=1 THEN
    IF p_hospital_action IS NULL OR p_hospital_action NOT IN ('approve','notify') THEN
      RETURN hr.roster_approval_error(422,'請選擇院級知會或簽核。');
    END IF;
  ELSIF p_hospital_action IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,'院級動作由緊接院級的主管決定。');
  END IF;

  SELECT a.role INTO sender_role FROM hr.approval_active_assignments() AS a
  WHERE a.department_id=p_unit AND a.employee_id=p_actor ORDER BY (a.role='head') DESC,a.manager_id LIMIT 1;
  SELECT m.employee_id,m.role INTO receiver FROM hr.roster_packet_manager(parent_unit) AS m;
  IF p_unit=1 THEN
    SELECT p_actor AS employee_id,sender_role AS role INTO receiver;
  END IF;
  choice:=coalesce(p_hospital_action,'approve');
  IF receiver.employee_id IS NULL AND choice='approve' THEN
    IF parent_unit<>1 THEN
      RETURN hr.roster_approval_error(409,'上層承接人待確認，請由管理者核對主管指派。');
    END IF;
    blocked:='院級簽核人待分派，已列入管理者待處理。';
  END IF;
  combined:=parent_unit=1 AND choice='approve' AND receiver.employee_id IS NOT DISTINCT FROM p_actor;
  end_here:=coalesce(parent_unit=1,false) AND (choice='notify' OR combined);

  SELECT version_id INTO v FROM hr.roster_version
    WHERE department_id=p_unit AND month_start=p_month AND status='draft' FOR UPDATE;
  IF v IS NULL THEN
    INSERT INTO hr.roster_version (department_id,month_start,version_no,updated_by_employee_id)
      SELECT p_unit,p_month,coalesce(max(version_no),0)+1,p_actor
      FROM hr.roster_version WHERE department_id=p_unit AND month_start=p_month
      RETURNING version_id INTO v;
  END IF;
  INSERT INTO hr.roster_approval_case(version_id,submitted_by,initiated_by,initiator_role,is_late,block_reason,workflow_mode)
    VALUES(v,p_actor,p_actor,sender_role,statement_timestamp()>=hr.roster_approval_due(p_month,p_due_day),blocked,'aggregate')
    RETURNING case_id INTO new_case;
  INSERT INTO hr.roster_approval_dependency(parent_case_id,child_case_id)
    SELECT new_case,c.case_id FROM hr.roster_packet_children(p_actor,p_unit,p_month) AS c WHERE c.accepted;
  PERFORM hr.roster_packet_record_child_steps(new_case,p_unit,p_actor,false);
  INSERT INTO hr.roster_approval_case_member(case_id,submission_id)
    SELECT new_case,m.submission_id FROM hr.roster_packet_members(p_unit,p_month) AS m;
  UPDATE hr.roster_version SET status='submitted' WHERE version_id=v OR version_id IN (
    SELECT m.version_id FROM hr.roster_packet_members(p_unit,p_month) AS m WHERE m.status='submitted'
  );

  IF p_unit<>1 AND NOT coalesce(combined,false) THEN
    INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,action,status)
      VALUES(new_case,1,p_actor,ARRAY[p_unit],'approve','approved');
  END IF;
  INSERT INTO hr.roster_approval_step(case_id,position,employee_id,department_ids,hospital_role,action,status)
    VALUES(new_case,CASE WHEN p_unit=1 THEN 1 ELSE 2 END,receiver.employee_id,
      CASE WHEN combined THEN ARRAY[1,p_unit] ELSE ARRAY[coalesce(parent_unit,1)] END,
      CASE WHEN p_unit=1 OR parent_unit=1 THEN receiver.role END,
      choice,CASE WHEN combined THEN 'approved' ELSE 'waiting' END);
  INSERT INTO hr.roster_approval_event(case_id,actor_id,action) VALUES(new_case,p_actor,'submit');
  IF p_unit<>1 THEN
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action)
      VALUES(new_case,CASE WHEN combined THEN 2 ELSE 1 END,p_actor,'approve');
  END IF;

  issue:=hr.roster_packet_issue(new_case);
  IF issue IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE='P7042',MESSAGE=issue;
  END IF;
  IF end_here THEN
    PERFORM hr.roster_packet_finish(p_actor,new_case);
  END IF;
  RETURN jsonb_build_object('caseId',new_case::text,'effective',end_here);
EXCEPTION WHEN SQLSTATE 'P7042' THEN
  RETURN hr.roster_approval_error(422,SQLERRM);
END;
$$;

CREATE FUNCTION hr.roster_packet_return_member(p_actor integer,p_submission bigint,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  m hr.roster_member_submission%ROWTYPE;
BEGIN
  SELECT * INTO m FROM hr.roster_member_submission WHERE submission_id=p_submission;
  IF NOT FOUND OR NOT hr.roster_packet_can_send(p_actor,hr.roster_packet_owner(m.department_id,0)) THEN
    RETURN hr.roster_approval_error(404,'找不到可退回的個人班表。');
  END IF;
  PERFORM hr.roster_month_workflow_lock(m.month_start);
  SELECT * INTO STRICT m FROM hr.roster_member_submission WHERE submission_id=p_submission FOR UPDATE;
  IF m.status<>'submitted' OR hr.roster_member_is_aggregated(p_submission) THEN
    RETURN hr.roster_approval_error(409,'個人班表已異動或已納入彙整。');
  END IF;
  IF coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
    RETURN hr.roster_approval_error(422,'請填寫退回原因，最多 500 字。');
  END IF;
  UPDATE hr.roster_member_submission SET status='returned' WHERE submission_id=p_submission;
  INSERT INTO hr.roster_member_submission_event(submission_id,actor_id,action,reason)
    VALUES(p_submission,p_actor,'return',p_reason);
  RETURN jsonb_build_object('submissionId',p_submission::text);
END;
$$;

CREATE FUNCTION hr.roster_packet_can_withdraw(p_actor integer,p_case bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS(
    SELECT 1 FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    WHERE a.case_id=p_case AND a.submitted_by=p_actor AND v.status='submitted'
      AND hr.roster_packet_can_send(p_actor,v.department_id) AND NOT hr.roster_packet_is_captured(p_case)
  )
$$;

CREATE FUNCTION hr.roster_packet_review(
  p_actor integer,p_case bigint,p_action text,p_position integer,p_reason text,p_hospital_action text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  a hr.roster_approval_case%ROWTYPE;
  v hr.roster_version%ROWTYPE;
  recipient hr.roster_approval_step%ROWTYPE;
  issue text;
BEGIN
  SELECT * INTO a FROM hr.roster_approval_case WHERE case_id=p_case;
  SELECT * INTO v FROM hr.roster_version WHERE version_id=a.version_id;
  IF v.version_id IS NULL THEN RETURN hr.roster_approval_error(404,'找不到班表彙整。'); END IF;
  PERFORM hr.roster_month_workflow_lock(v.month_start);
  SELECT * INTO STRICT v FROM hr.roster_version WHERE version_id=a.version_id FOR UPDATE;
  IF v.status<>'submitted' OR hr.roster_packet_is_captured(p_case) THEN
    RETURN hr.roster_approval_error(409,'班表已處理或已納入上層彙整。');
  END IF;

  IF p_action='withdraw' THEN
    IF NOT hr.roster_packet_can_withdraw(p_actor,p_case) THEN
      RETURN hr.roster_approval_error(403,'目前身分不可取回此彙整。');
    END IF;
  ELSE
    SELECT * INTO recipient FROM hr.roster_approval_step
      WHERE case_id=p_case AND position=p_position AND status='waiting' AND action='approve';
    IF recipient.employee_id IS DISTINCT FROM p_actor
      OR NOT hr.roster_packet_can_return(p_actor,p_case) THEN
      RETURN hr.roster_approval_error(403,'目前身分不可處理此彙整。');
    END IF;
  END IF;

  IF p_action IN ('return','withdraw') THEN
    IF p_action='return' AND coalesce(char_length(p_reason),0) NOT BETWEEN 1 AND 500 THEN
      RETURN hr.roster_approval_error(422,'請填寫退回原因，最多 500 字。');
    END IF;
    PERFORM hr.roster_packet_record_child_steps(p_case,v.department_id,p_actor,true);
    UPDATE hr.roster_version SET status='draft'
      WHERE version_id<>v.version_id AND version_id IN (SELECT * FROM hr.roster_packet_versions(p_case,false));
    UPDATE hr.roster_version SET status=CASE WHEN p_action='return' THEN 'returned' ELSE 'withdrawn' END
      WHERE version_id=v.version_id;
    PERFORM hr.roster_approval_open_draft(v.version_id,p_actor,true);
    IF p_action='return' THEN
      UPDATE hr.roster_approval_step SET status='returned' WHERE case_id=p_case AND position=recipient.position;
    END IF;
    INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action,reason)
      VALUES(p_case,recipient.position,p_actor,p_action,p_reason);
    RETURN jsonb_build_object('caseId',p_case::text);
  END IF;
  IF p_action<>'approve' THEN
    RETURN hr.roster_approval_error(422,'彙整班表需要補正時請退回。');
  END IF;
  IF NOT (1=ANY(recipient.department_ids)) THEN
    RETURN hr.roster_approval_error(409,'請在本層收件到齊後使用「彙整送出」。');
  END IF;
  IF p_hospital_action IS NOT NULL THEN
    RETURN hr.roster_approval_error(422,'院級處理方式已由前一層決定。');
  END IF;
  issue:=hr.roster_packet_issue(p_case);
  IF issue IS NOT NULL THEN RETURN hr.roster_approval_error(422,issue); END IF;
  UPDATE hr.roster_approval_step SET status='approved' WHERE case_id=p_case AND position=recipient.position;
  INSERT INTO hr.roster_approval_event(case_id,position,actor_id,action)
    VALUES(p_case,recipient.position,p_actor,'approve');
  PERFORM hr.roster_packet_finish(p_actor,p_case);
  RETURN jsonb_build_object('caseId',p_case::text,'effective',true);
END;
$$;

ALTER FUNCTION hr.roster_approval_card(integer,bigint) RENAME TO roster_approval_card_before_packets;

CREATE FUNCTION hr.roster_approval_card(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT hr.roster_approval_card_before_packets(p_actor,p_case) ||
    CASE WHEN a.workflow_mode='aggregate' THEN jsonb_build_object(
      'workflowMode','aggregate','canReturn',hr.roster_packet_can_return(p_actor,p_case),
      'canWithdraw',hr.roster_packet_can_withdraw(p_actor,p_case),'needsHospitalAction',false,
      'canReview',hr.roster_packet_can_return(p_actor,p_case) AND EXISTS(
        SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=p_case AND s.employee_id=p_actor
          AND s.status='waiting' AND s.action='approve' AND 1=ANY(s.department_ids)
      )) ELSE '{}' END
  FROM hr.roster_approval_case AS a WHERE a.case_id=p_case
$$;

ALTER FUNCTION hr.roster_approval_detail(integer,bigint) RENAME TO roster_approval_detail_before_packets;

CREATE FUNCTION hr.roster_approval_detail(p_actor integer,p_case bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  detail jsonb:=hr.roster_approval_detail_before_packets(p_actor,p_case);
BEGIN
  IF detail?'error' OR NOT EXISTS(
    SELECT 1 FROM hr.roster_approval_case WHERE case_id=p_case AND workflow_mode='aggregate'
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

CREATE FUNCTION hr.roster_packet_queue(p_actor integer,p_month date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH cards AS (
    SELECT card.body,a.submitted_at,v.status FROM hr.roster_approval_case AS a JOIN hr.roster_version AS v USING(version_id)
    CROSS JOIN LATERAL (SELECT hr.roster_approval_card(p_actor,a.case_id) AS body) AS card
    WHERE v.month_start=p_month AND (
      (v.status='submitted' AND ((
        a.workflow_mode='aggregate' AND NOT hr.roster_packet_is_captured(a.case_id)
          AND (hr.roster_packet_can_return(p_actor,a.case_id) OR hr.has_system_admin_grant(p_actor))
      ) OR (a.workflow_mode='legacy' AND (
        hr.has_system_admin_grant(p_actor) OR EXISTS(
          SELECT 1 FROM hr.roster_approval_step AS s WHERE s.case_id=a.case_id AND s.employee_id=p_actor
            AND s.action='approve' AND s.status='waiting' AND s.position=(
              SELECT min(candidate.position) FROM hr.roster_approval_step AS candidate
              WHERE candidate.case_id=a.case_id AND candidate.action='approve' AND candidate.status='waiting'
            )
        )
      )))) OR (v.status='effective' AND (
        (card.body->>'notice')::boolean OR (a.block_reason IS NOT NULL AND hr.has_system_admin_grant(p_actor))
      ))
    )
    ORDER BY (v.status='submitted') DESC,a.submitted_at DESC LIMIT 100
  )
  SELECT (hr.roster_approval_queue(p_actor)-'cards') || jsonb_build_object(
    'cards',coalesce((SELECT jsonb_agg(body ORDER BY (status='submitted') DESC,submitted_at DESC) FROM cards),'[]'),
    'aggregations',coalesce((
    SELECT jsonb_agg(stage.body ORDER BY d.sort_order,d.department_id)
    FROM hr.department AS d
    CROSS JOIN LATERAL (SELECT hr.roster_packet_status(p_actor,d.department_id,p_month) AS body) AS stage
    WHERE d.is_active AND hr.roster_packet_owner(d.department_id,0)=d.department_id
      AND (hr.roster_packet_can_send(p_actor,d.department_id) OR hr.has_system_admin_grant(p_actor))
      AND (jsonb_array_length(stage.body->'members')+jsonb_array_length(stage.body->'children')>0 OR stage.body->>'caseId' IS NOT NULL)
  ),'[]'))
$$;

CREATE FUNCTION hr.roster_packet_member_steps(p_unit integer,p_submission bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE lineage AS (
    SELECT a.case_id,v.department_id
    FROM hr.roster_approval_case_member AS link JOIN hr.roster_approval_case AS a USING(case_id)
    JOIN hr.roster_version AS v USING(version_id)
    WHERE link.submission_id=p_submission AND v.status IN ('submitted','effective')
    UNION
    SELECT a.case_id,v.department_id FROM lineage AS child
    JOIN hr.roster_approval_dependency AS dep ON dep.child_case_id=child.case_id
    JOIN hr.roster_approval_case AS a ON a.case_id=dep.parent_case_id
    JOIN hr.roster_version AS v USING(version_id)
    WHERE v.status IN ('submitted','effective')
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

CREATE FUNCTION hr.roster_packet_state(p_actor integer,p_unit integer,p_month date,p_due_day integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  base jsonb:=hr.roster_approval_state(p_actor,p_unit,p_month,p_due_day);
  a bigint:=(base->>'caseId')::bigint;
BEGIN
  IF base?'error' THEN RETURN base; END IF;
  RETURN base || jsonb_build_object('canSubmit',false,'missingUnits','[]'::jsonb,
    'canWithdraw',CASE WHEN EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=a AND workflow_mode='aggregate')
      THEN hr.roster_packet_can_withdraw(p_actor,a) ELSE (base->>'canWithdraw')::boolean END,
    'members',coalesce((
      SELECT jsonb_object_agg(id,body||jsonb_build_object('steps',hr.roster_packet_member_steps(p_unit,(body->>'submissionId')::bigint)))
      FROM jsonb_each(hr.roster_member_states(p_actor,p_unit,p_month,p_due_day)) AS member(id,body)
    ),'{}'));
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
  IF operation IN ('state','memberSubmit','aggregate','preview','previewActors') THEN unit_id:=(p_request->>'unitId')::integer; END IF;
  IF operation IN ('state','memberSubmit','aggregate','queue') THEN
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
  IF operation='aggregate' THEN RETURN hr.roster_packet_submit(p_actor,unit_id,month_start,p_due_day,hospital_action); END IF;
  IF operation='returnMember' THEN RETURN hr.roster_packet_return_member(p_actor,submission_id,reason); END IF;
  IF operation IN ('withdraw','approve','return','reject') THEN
    IF char_length(reason)>500 THEN RETURN hr.roster_approval_error(422,'處理原因最多 500 字。'); END IF;
    IF EXISTS(SELECT 1 FROM hr.roster_approval_case WHERE case_id=approval_id AND workflow_mode='aggregate') THEN
      RETURN hr.roster_packet_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
    END IF;
    RETURN hr.roster_approval_review(p_actor,approval_id,operation,(p_request->>'position')::integer,reason,hospital_action);
  END IF;
  RETURN hr.roster_approval_error(403,'目前身分不可執行此作業。');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow THEN
  RETURN hr.roster_approval_error(400,'班表簽核資料格式有誤。');
END;
$$;

DO $permissions$
DECLARE
  principal name;
  principals text:='PUBLIC';
  signatures text;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'hr_collector','anon','authenticated','service_role','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot'
  ) LOOP
    principals:=principals||', '||quote_ident(principal);
  END LOOP;
  SELECT string_agg(format('hr.%I(%s)',p.proname,pg_get_function_identity_arguments(p.oid)),', ') INTO signatures
  FROM pg_proc AS p WHERE p.pronamespace='hr'::regnamespace AND (
    p.proname LIKE 'roster_packet_%' OR p.proname IN ('roster_approval_card','roster_approval_detail')
  );
  EXECUTE 'REVOKE ALL ON FUNCTION '||signatures||' FROM '||principals;
  EXECUTE 'REVOKE ALL ON TABLE hr.roster_approval_case_member FROM '||principals;
END;
$permissions$;

RESET ROLE;
