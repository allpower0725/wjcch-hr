"""主管簽核 counts the rosters waiting on a manager in every month, as each month's own view counts them."""

from datetime import date

from test_roster_aggregation import org, request  # noqa: F401 (org is a fixture)


DECEMBER = date(2026, 12, 1)
JANUARY = date(2027, 1, 1)


def submit_off_day(conn, unit, employee, month):
    saved = conn.execute(
        """SELECT hr.roster_draft_save(%s, %s, %s, %s, 0, ARRAY[%s::date],
          'off', '{}'::integer[], '{}'::integer[], 'R', NULL, false)""",
        (employee, unit, employee, month, month),
    ).fetchone()[0]
    assert saved.get("revision") == 1, saved
    submitted = request(conn, employee, "memberSubmit", unitId=unit, employeeId=employee,
                        month=month.strftime("%Y-%m"), revision=1)
    assert submitted.get("submissionId"), submitted


def waiting(conn, actor):
    return conn.execute(
        "SELECT to_char(month_start, 'YYYY-MM'), waiting FROM hr.roster_review_waiting(%s) ORDER BY month_start",
        (actor,),
    ).fetchall()


def month_count(conn, actor, month):
    """What 主管簽核 counted for one month: units ready to send and cases at the actor's step, not notices."""
    index = request(conn, actor, "reviewUnits", month=month)
    return (sum(unit["status"] == "ready" for unit in index["units"]) +
            sum(not card["notice"] and card["status"] == "submitted" for card in index["cards"]))


def assert_each_month_agrees(conn, actor, months):
    counts = waiting(conn, actor)
    for month in months:
        listed = request(conn, actor, "reviewUnits", month=month)["waitingMonths"]
        assert listed == [{"month": m, "count": c} for m, c in counts]
        assert dict(counts).get(month, 0) == month_count(conn, actor, month)


def test_every_month_with_work_waiting_is_counted(org):
    conn, _, pediatrics, hospital, acting, manager, first, second, _ = org
    assert waiting(conn, manager) == [] and waiting(conn, acting) == []

    submit_off_day(conn, pediatrics, first, DECEMBER)
    submit_off_day(conn, pediatrics, second, JANUARY)
    assert waiting(conn, manager) == [("2026-12", 1), ("2027-01", 1)]
    assert waiting(conn, acting) == []
    assert_each_month_agrees(conn, manager, ["2026-12", "2027-01", "2027-02"])

    december = request(conn, manager, "aggregate", scope="unit", unitId=pediatrics, month="2026-12")["caseId"]
    assert waiting(conn, manager) == [("2027-01", 1)]
    assert waiting(conn, acting) == [("2026-12", 1)]
    assert_each_month_agrees(conn, manager, ["2026-12", "2027-01"])
    assert_each_month_agrees(conn, acting, ["2026-12", "2027-01"])

    final = request(conn, acting, "approve", caseId=december, position=2, hospitalAction="notify")["caseId"]
    assert waiting(conn, acting) == []
    notices = request(conn, hospital, "reviewUnits", month="2026-12")["cards"]
    assert any(card["caseId"] == final and card["notice"] for card in notices)
    assert_each_month_agrees(conn, hospital, ["2026-12", "2027-01"])


def test_waiting_months_are_read_only_through_the_review_list(org):
    conn = org[0]
    acl = conn.execute("""SELECT proacl IS NOT NULL, coalesce((SELECT array_agg(a.grantee::regrole::text ORDER BY 1)
        FROM aclexplode(p.proacl) AS a WHERE a.grantee <> p.proowner), '{}')
      FROM pg_proc AS p WHERE p.oid = 'hr.roster_review_waiting(integer)'::regprocedure""").fetchone()
    assert acl == (True, [])
