import type { EmployeeUnit } from "./employee-maintenance"
import { serviceNote, type ReportMetric } from "./monthly-report"

/** One person's numbers of a month, in minutes, and what they have left today. */
export type ChartPerson = {
  employeeId: number
  employeeNo: string
  name: string
  /** 計時 staff: their hours are shown and never averaged. */
  hourly: boolean
  /** Null for people not in service that month. */
  month: {
    /** The unit whose roster of the month they are on, or their own. */
    unitId: number
    joined: string | null
    resigned: string | null
    onLeave: boolean
    longLeave: boolean
    rostered: boolean
    workMinutes: number
    leaveMinutes: number
    punch: "exempt" | "none" | null
    /** Clock-ins decided, after breaks as well, and those of them late. */
    judged: number
    lateCount: number
    lateMinutes: number
    overtimeComp: number
    overtimePay: number
  } | null
  /** Null for people no longer in service, or not yet. annualMinutes is null without an opening balance. */
  balance: { unitId: number; annualMinutes: number | null; compMinutes: number } | null
}

export type ChartReport = {
  today: string
  month: string
  firstMonth: string
  lastMonth: string
  units: EmployeeUnit[]
  /** Everyone in the hospital, whichever unit the page shows. */
  people: ChartPerson[]
}

export const metricTabs: readonly (readonly [ReportMetric, string])[] =
  [["hours", "上班工時"], ["late", "遲到"], ["overtime", "加班"], ["balance", "剩餘假"]]

/** Each series keeps its colour on every chart; hourly is a lighter step of the same blue. */
export type Series = "main" | "hourly" | "comp" | "pay" | "annual"
type Bar = { series: Series; label: string; minutes: number | null }

export type ChartRow = {
  id: number
  name: string
  /** What stands small beside the name: whom the average covers, or how often someone was late. */
  note: string
  hourly: boolean
  /** The bars one after another in one track; of 剩餘假, each in a track of its own. */
  bars: Bar[]
  /** What the row is sorted by and labelled with; null where nothing can be said. */
  value: number | null
  detail: [label: string, value: string][]
}

/** A unit or person the chart leaves out, and why: a bar of zero would say something else. */
export type LeftOut = { id: number; name: string; reason: string }

export type ReportChart = {
  title: string
  count: string
  rule: string
  /** What the numbers read in. */
  unit: "小時" | "分鐘"
  rows: ChartRow[]
  leftOut: LeftOut[]
  leftOutTitle: string
  leftOutCount: string
  empty: string
  summary: { label: string; value: string; unit: string }[]
  legend: { series: Series; label: string }[]
  references: { kind: "calendar" | "mean"; label: string; minutes: number }[]
  /** Values along the axis, in minutes, from 0 to its end. */
  ticks: number[]
}

export type ChartSort = "high" | "comp" | "order"

/** The units of a whole chart, or the people of one unit. */
export type ChartLevel = { members: number } | { scope: number | null }

const sum = <T>(items: T[], of: (item: T) => number) => items.reduce((total, item) => total + of(item), 0)
const mean = <T>(items: T[], of: (item: T) => number) => items.length ? sum(items, of) / items.length : null

/** 165.3, 168: hours to one decimal. */
export const hoursText = (minutes: number) => (Math.round(minutes / 6) / 10 || 0).toString()
const hours = (minutes: number) => `${hoursText(minutes)} 小時`
const wholeMinutes = (minutes: number) => `${Math.round(minutes)} 分鐘`
const signed = (minutes: number) => `${Math.round(minutes / 6) > 0 ? "+" : ""}${hours(minutes)}`

const isParent = (units: EmployeeUnit[], id: number) => units.some((unit) => unit.parentId === id)

/** A unit with none below it has only its people to show; one asked for by name shows its own people alone. */
export function chartLevel(units: EmployeeUnit[], { unit, members }: { unit: number | null; members: number | null }): ChartLevel {
  const known = (id: number | null) => id !== null && units.some((item) => item.id === id)
  if (known(members)) return { members: members! }
  if (!known(unit)) return { scope: null }
  return isParent(units, unit!) ? { scope: unit } : { members: unit! }
}

function unitsWithin(units: EmployeeUnit[], scope: number | null) {
  if (scope === null) return units
  const within = new Set([scope])
  // Every unit comes after the one above it.
  for (const unit of units) if (unit.parentId !== null && within.has(unit.parentId)) within.add(unit.id)
  return units.filter((unit) => within.has(unit.id))
}

const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000]

/** At most seven round values from 0 that reach the longest bar. */
export function axisTicks(most: number, minutesEach: number) {
  const top = Math.max(most / minutesEach, 1)
  const step = steps.find((size) => top / size <= 6) ?? 20000
  return Array.from({ length: Math.ceil(top / step - 1e-9) + 1 }, (_, index) => index * step * minutesEach)
}

type Month = NonNullable<ChartPerson["month"]>
type Balance = NonNullable<ChartPerson["balance"]>
type InMonth = ChartPerson & { month: Month }
type InService = ChartPerson & { balance: Balance }

const partial = ({ month }: InMonth) => month.joined !== null || month.resigned !== null
const listed = (parts: (string | false)[]) => parts.filter(Boolean).join("・")

/** What a metric makes of a group of people: a unit's, or one person alone. */
type Measure<P> = {
  /** Whether anything can be said of the person. */
  shown(person: P): boolean
  /** Whether the person counts towards an average. */
  averaged(person: P): boolean
  minutes(person: P): number
  reason(person: P): string
  unitNote(people: P[]): string
  personNote(person: P): string
  detail(people: P[], alone: boolean): [string, string][]
  bars(people: P[], alone: boolean): Bar[]
}

const net = ({ month }: InMonth) => month.workMinutes - month.leaveMinutes
const overtimeOf = ({ month }: InMonth) => month.overtimeComp + month.overtimePay

const hoursMeasure = (calendar: number | undefined): Measure<InMonth> => {
  const averaged = (person: InMonth) => person.month.rostered && !person.hourly && !partial(person)
  return {
    averaged, minutes: net,
    shown: (person) => person.month.rostered,
    reason: ({ month }) => month.onLeave ? "留職停薪" : month.longLeave ? "長假" : "沒有生效班表",
    unitNote(people) {
      const rostered = people.filter((person) => person.month.rostered)
      const hourly = rostered.filter((person) => person.hourly).length
      const short = rostered.filter((person) => !person.hourly && partial(person)).length
      return listed([`${rostered.filter(averaged).length} 人`, hourly > 0 && `計時 ${hourly} 人不計`, short > 0 && `到離職 ${short} 人不計`])
    },
    personNote: ({ month }) => serviceNote(month),
    detail(people, alone) {
      const counted = alone ? people : people.filter(averaged)
      const values = counted.map(net)
      const difference: [string, string][] = calendar === undefined || !counted.length ? []
        : [["與行事曆工時相差", signed(mean(counted, net)! - calendar)]]
      if (alone) return [["班表工時", hours(people[0].month.workMinutes)], ["已核准請假", hours(people[0].month.leaveMinutes)], ...difference]
      return [["最高", hours(Math.max(...values))], ["最低", hours(Math.min(...values))], ...difference]
    },
    bars: (people, alone) => [{ series: alone && people[0].hourly ? "hourly" : "main", label: "", minutes: mean(alone ? people : people.filter(averaged), net) }],
  }
}

const lateMeasure: Measure<InMonth> = {
  shown: (person) => person.month.judged > 0,
  averaged: (person) => person.month.judged > 0,
  minutes: (person) => person.month.lateMinutes,
  reason: ({ month }) => month.punch === "exempt" ? "免打卡" : month.punch === "none" ? "未設定打卡帳號" : "沒有可判定的打卡",
  unitNote: (people) => {
    const judged = people.filter((person) => person.month.judged > 0)
    return `${judged.length} 人・遲到 ${sum(judged, (person) => person.month.lateCount)} 次`
  },
  personNote: ({ month }) => listed([month.lateCount ? `遲到 ${month.lateCount} 次` : "沒有遲到", serviceNote(month)]),
  detail(people) {
    const count = sum(people, (person) => person.month.lateCount)
    const total = sum(people, (person) => person.month.lateMinutes)
    return [["遲到次數", `${count} 次`], ["遲到合計", wholeMinutes(total)], ...count ? [["平均每次", wholeMinutes(total / count)] as [string, string]] : []]
  },
  bars: (people) => [{ series: "main", label: "", minutes: mean(people.filter((person) => person.month.judged > 0), (person) => person.month.lateMinutes) }],
}

const overtimeMeasure: Measure<InMonth> = {
  shown: () => true,
  averaged: () => true,
  minutes: overtimeOf,
  reason: () => "",
  unitNote: (people) => {
    const some = people.filter((person) => overtimeOf(person) > 0).length
    return `${people.length} 人・${some ? `${some} 人有加班` : "沒有加班"}`
  },
  personNote: ({ month }) => serviceNote(month),
  detail: (people) => overtimeMeasure.bars(people, true).map(({ label, minutes }) => [label, hours(minutes ?? 0)]),
  bars: (people) => [
    { series: "comp", label: "補休", minutes: mean(people, (person) => person.month.overtimeComp) },
    { series: "pay", label: "加班費", minutes: mean(people, (person) => person.month.overtimePay) },
  ],
}

const hasAnnual = (person: InService) => person.balance.annualMinutes !== null
const balanceMeasure: Measure<InService> = {
  shown: () => true,
  averaged: () => true,
  minutes: (person) => person.balance.annualMinutes ?? 0,
  reason: () => "",
  unitNote: (people) => {
    const unset = people.filter((person) => !hasAnnual(person)).length
    return listed([`${people.length} 人`, unset > 0 && `特休未設定 ${unset} 人`])
  },
  personNote: () => "",
  detail: (people) => balanceMeasure.bars(people, true).map(({ label, minutes }) => [label, minutes === null ? "未設定" : hours(minutes)]),
  bars: (people) => [
    { series: "annual", label: "特休", minutes: mean(people.filter(hasAnnual), (person) => person.balance.annualMinutes ?? 0) },
    { series: "comp", label: "補休", minutes: mean(people, (person) => person.balance.compMinutes) },
  ],
}

const texts: Record<ReportMetric, { units: string; members: string; rule(today: string): string; empty: string }> = {
  hours: { units: "各單位上班平均工時", members: "上班工時", rule: () => "班表工時扣除已核准的請假，平均不含計時人員。", empty: "沒有生效班表" },
  late: { units: "各單位每人平均遲到時間", members: "遲到時間", rule: () => "遲到總分鐘數除以需要打卡的人數，只算仍為遲到的班次。", empty: "沒有可判定的打卡" },
  overtime: { units: "各單位每人平均加班時數", members: "加班時數", rule: () => "已核准並依打卡認列的加班，平均以單位所有同仁計算。", empty: "沒有同仁" },
  balance: { units: "各單位每人平均剩餘時數", members: "剩餘時數", rule: (today) => `截至今天（${today.replaceAll("-", "/")}），不隨月份改變。特休與補休分開計算。`, empty: "沒有同仁" },
}

/** Everything one chart shows. calendarMinutes: the month's hours by the hospital calendar, left out where it is unknown. */
export function buildChart(report: Pick<ChartReport, "units" | "people" | "today">, { metric, level, sort, calendarMinutes }: {
  metric: ReportMetric
  level: ChartLevel
  sort: ChartSort
  calendarMinutes?: number
}): ReportChart {
  const input = { report, metric, level, sort, calendarMinutes }
  if (metric === "balance") {
    return build(input, report.people.filter((person): person is InService => person.balance !== null), (person) => person.balance.unitId, balanceMeasure)
  }
  const measure = { hours: hoursMeasure(calendarMinutes), late: lateMeasure, overtime: overtimeMeasure }[metric]
  return build(input, report.people.filter((person): person is InMonth => person.month !== null), (person) => person.month.unitId, measure)
}

function build<P extends ChartPerson>({ report, metric, level, sort, calendarMinutes }: {
  report: Pick<ChartReport, "units" | "people" | "today">
  metric: ReportMetric
  level: ChartLevel
  sort: ChartSort
  calendarMinutes?: number
}, people: P[], unitOf: (person: P) => number, measure: Measure<P>): ReportChart {
  const text = texts[metric]
  const alone = "members" in level
  const balance = metric === "balance"
  const within = alone ? [] : unitsWithin(report.units, level.scope)
  const inScope = new Set(alone ? [level.members] : within.map((unit) => unit.id))
  const everyone = people.filter((person) => inScope.has(unitOf(person)))
  const name = (id: number) => report.units.find((unit) => unit.id === id)?.name ?? ""

  const groups = alone
    ? everyone.map((person) => ({ id: person.employeeId, name: person.name, hourly: person.hourly, people: [person] }))
    : within.map((unit) => ({ id: unit.id, name: unit.name, hourly: false, people: everyone.filter((person) => unitOf(person) === unit.id) }))
      .filter((group) => group.people.length)
  const rows: ChartRow[] = []
  const leftOut: LeftOut[] = []
  for (const group of groups) {
    const shown = group.people.filter(measure.shown)
    const bars = shown.length ? measure.bars(shown, alone) : []
    const known = bars.filter((bar) => bar.minutes !== null)
    if (!known.length) {
      leftOut.push({ id: group.id, name: group.name,
        reason: alone ? measure.reason(group.people[0]) : shown.length ? "只有計時或當月到離職的同仁" : "" })
      continue
    }
    rows.push({
      id: group.id, name: group.name, hourly: group.hourly, bars,
      note: alone ? measure.personNote(group.people[0]) : measure.unitNote(group.people),
      value: balance ? bars[0].minutes : sum(known, (bar) => bar.minutes ?? 0),
      detail: measure.detail(shown, alone),
    })
  }
  if (sort !== "order") {
    const key = (row: ChartRow) => (balance && sort === "comp" ? row.bars[1].minutes : row.value) ?? -Infinity
    rows.sort((first, second) => key(second) === key(first) ? 0 : key(second) - key(first))
  }

  const counted = everyone.filter((person) => measure.shown(person) && measure.averaged(person))
  const average = balance ? null : mean(counted, measure.minutes)
  const show = metric === "late" ? (minutes: number) => String(Math.round(minutes)) : hoursText
  const unit = metric === "late" ? "分鐘" : "小時"
  const references: ReportChart["references"] = []
  if (alone && average !== null && everyone.length > 1) references.push({ kind: "mean", label: `單位平均 ${show(average)}`, minutes: average })
  if (metric === "hours" && calendarMinutes !== undefined && rows.length) {
    references.push({ kind: "calendar", label: `行事曆工時 ${show(calendarMinutes)}`, minutes: calendarMinutes })
  }

  const summary: ReportChart["summary"] = []
  const averageLabel = alone ? "單位平均" : level.scope === null ? "全院平均" : "平均"
  if (balance) {
    for (const bar of everyone.length ? measure.bars(everyone, alone) : []) {
      summary.push(bar.minutes === null ? { label: `${bar.label}平均`, value: "未設定", unit: "" } : { label: `${bar.label}平均`, value: hoursText(bar.minutes), unit: "小時" })
    }
  } else if (average !== null) {
    summary.push({ label: averageLabel, value: show(average), unit })
    if (metric === "late") summary.push({ label: "遲到", value: String(sum(everyone, (person) => person.month?.lateCount ?? 0)), unit: "次" })
    if (metric === "hours" && calendarMinutes !== undefined) summary.push({ label: "行事曆工時", value: show(calendarMinutes), unit })
    summary.push({ label: "列入", value: String(counted.length), unit: "人" })
  }

  const legend: ReportChart["legend"] = metric === "overtime" ? [{ series: "comp", label: "補休" }, { series: "pay", label: "加班費" }]
    : balance ? [{ series: "annual", label: "特休" }, { series: "comp", label: "補休" }]
      : metric === "hours" && alone && rows.some((row) => row.hourly) ? [{ series: "main", label: "正職" }, { series: "hourly", label: "計時（不列入平均）" }] : []
  const longest = Math.max(0, ...references.map((line) => line.minutes),
    ...rows.map((row) => balance ? Math.max(...row.bars.map((bar) => bar.minutes ?? 0)) : row.value ?? 0))
  const noReason = leftOut.every((item) => !item.reason)
  return {
    title: alone ? `${name(level.members)}　${text.members}` : text.units,
    count: alone ? `${groups.length} 人` : `${groups.length} 個單位`,
    rule: text.rule(report.today) + (alone ? "" : "點選單位查看每位同仁。"),
    unit, rows, leftOut, summary, legend, references,
    leftOutTitle: alone ? "未列入圖表" : noReason ? `${text.empty}的單位` : "未列入圖表的單位",
    leftOutCount: alone ? `${leftOut.length} 人` : `${leftOut.length} 個`,
    empty: metric === "hours" || metric === "late" ? `這個月${text.empty}。` : `這個單位${text.empty}。`,
    ticks: axisTicks(longest, unit === "分鐘" ? 1 : 60),
  }
}

/** What a bar's end reads: 165.3 小時, 85 分鐘. */
export const valueText = (minutes: number, unit: ReportChart["unit"]) => unit === "分鐘" ? wholeMinutes(minutes) : hours(minutes)
