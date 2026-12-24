import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import FeatureRoute from "../[feature]/page"
import { AnimatedMain } from "../../components/animated-main"
import { AttendanceView } from "../../components/attendance-view"
import { FeatureHeader } from "../../components/feature-header"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { UnitAttendanceBoard } from "../../components/unit-attendance"
import { unitAttendanceFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { taipeiDate } from "../../lib/roster-draft"
import { parseUnitAttendanceQuery, unitAttendanceHref } from "../../lib/unit-attendance"
import { readUnitDay, readUnitMonth, readUnitPerson } from "../../lib/unit-attendance-db"
import { Notice } from "../../components/notice"
import styles from "../../components/roster-workspace.module.css"
import own from "../../components/unit-attendance.module.css"

export const metadata: Metadata = { title: unitAttendanceFeature.title }

export default async function UnitAttendancePage({ searchParams }: PageProps<"/unit-attendance">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: unitAttendanceFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={unitAttendanceFeature} database hosted={hosted} />

  const today = taipeiDate()
  const query = parseUnitAttendanceQuery(await searchParams, today)
  if (!query) notFound()
  const { view, unit, date, person, month } = query

  // While an administrator has switched identity, the page follows the switched person's access and units.
  const [read, identitySwitch] = await Promise.all([
    person ? readUnitPerson(mode, { employeeId: person, month })
      : view === "month" ? readUnitMonth(mode, { month: date.slice(0, 7), unitId: unit })
      : readUnitDay(mode, { date, unitId: unit }),
    rosterSwitchView(mode),
  ])
  const failure = "error" in read ? read : undefined
  if (failure?.status === 401) return <PortalEntry feature={unitAttendanceFeature} database hosted={hosted} />
  // A switch that no longer holds is refused too; its message is shown instead.
  const switchEnded = identitySwitch !== undefined && "error" in identitySwitch
  if (failure && [400, 403, 404].includes(failure.status) && !switchEnded) notFound()

  // Today stays out of the address, so the page opened again tomorrow shows tomorrow.
  const place = { view, unit, date: date === today ? undefined : date }
  const employee = "employee" in read ? read.employee : undefined

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={unitAttendanceFeature} title={employee && `${employee.name}的出勤`} intro={!person}
            back={person ? unitAttendanceHref(place) : "/"}
            backLabel={person ? "返回單位出勤" : "返回工作台"} />
          {failure ? <Notice tone="error" text={failure.error} />
            : "employee" in read ? (
              <>
                <p className={own.person}>
                  {[read.employee.employeeNo, read.employee.unit, read.employee.jobTitle, read.employee.onLeave && "留職停薪"]
                    .filter(Boolean).join("・")}
                </p>
                <AttendanceView key={`${read.employee.employeeId}-${read.attendance.month}`} attendance={read.attendance}
                  other={{ monthHref: `${unitAttendanceHref({ ...place, person: read.employee.employeeId })}&month=`, date }} />
              </>
            ) : "people" in read ? <UnitAttendanceBoard data={read} view={view} date={date} /> : null}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
