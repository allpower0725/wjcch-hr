import assert from "node:assert/strict"
import test from "node:test"
import { axisTicks, buildChart, chartLevel, hoursText, valueText, type ChartPerson, type ChartSort } from "./monthly-charts"
import type { ReportMetric } from "./monthly-report"

type Month = NonNullable<ChartPerson["month"]>
let last = 0
const person = (unitId: number, month: Partial<Month> | null = {}, fields: Partial<ChartPerson> = {}): ChartPerson => {
  last += 1
  return {
    employeeId: last, employeeNo: String(last).padStart(3, "0"), name: `同仁${last}`, hourly: false,
    month: month && {
      unitId, joined: null, resigned: null, onLeave: false, longLeave: false, rostered: true, workMinutes: 0, leaveMinutes: 0,
      punch: null, judged: 0, lateCount: 0, lateMinutes: 0, overtimeComp: 0, overtimePay: 0, ...month,
    },
    balance: { unitId, annualMinutes: null, compMinutes: 0 }, ...fields,
  }
}
const unit = (id: number, name: string, parentId: number | null) => ({ id, name, parentId, depth: parentId === null ? 0 : 1 })
// 護理部 has people of its own and two units below it.
const units = [unit(1, "醫院", null), unit(3, "護理部", 1), unit(5, "呼吸照護組", 3), unit(6, "門診組", 3), unit(9, "放射科", 1)]
const chart = (people: ChartPerson[], metric: ReportMetric, at: { unit?: number; members?: number } = {}, sort: ChartSort = "high", calendarMinutes?: number) =>
  buildChart({ units, people, today: "2026-12-25" }, { metric, sort, calendarMinutes, level: chartLevel(units, { unit: at.unit ?? null, members: at.members ?? null }) })
const labels = (items: { label: string; value: string }[]) => items.map(({ label, value }) => `${label} ${value}`)

test("a unit with none below it opens on its people, any other on its units", () => {
  assert.deepEqual(chartLevel(units, { unit: null, members: null }), { scope: null })
  assert.deepEqual(chartLevel(units, { unit: 3, members: null }), { scope: 3 })
  assert.deepEqual(chartLevel(units, { unit: 5, members: null }), { members: 5 })
  assert.deepEqual(chartLevel(units, { unit: null, members: 3 }), { members: 3 })
  // An address kept from another month may name a unit that is no longer listed.
  assert.deepEqual(chartLevel(units, { unit: 77, members: 88 }), { scope: null })
})

test("hours leave out approved leave, and the average leaves out 計時 staff and part months", () => {
  const people = [
    person(5, { workMinutes: 9600, leaveMinutes: 480 }), person(5, { workMinutes: 10080 }),
    person(5, { workMinutes: 3000 }, { hourly: true }), person(5, { workMinutes: 2400, joined: "2026-11-20" }),
    person(5, { rostered: false, longLeave: true }), person(6, { workMinutes: 12000 }),
    person(9, { rostered: false }), person(3, { workMinutes: 600 }, { hourly: true }),
  ]
  const whole = chart(people, "hours", {}, "high", 10080)
  assert.deepEqual(whole.rows.map((row) => [row.name, hoursText(row.value!), row.note]), [
    ["門診組", "200", "1 人"], ["呼吸照護組", "160", "2 人・計時 1 人不計・到離職 1 人不計"]])
  assert.deepEqual(whole.leftOut.map((item) => [item.name, item.reason]), [["護理部", "只有計時或當月到離職的同仁"], ["放射科", ""]])
  assert.equal(whole.leftOutTitle, "未列入圖表的單位")
  assert.equal(whole.count, "4 個單位")
  assert.deepEqual(labels(whole.summary), ["全院平均 173.3", "行事曆工時 168", "列入 3"])
  assert.deepEqual(whole.references.map((line) => line.label), ["行事曆工時 168"])
  assert.deepEqual(whole.rows[1].detail, [["最高", "168 小時"], ["最低", "152 小時"], ["與行事曆工時相差", "-8 小時"]])

  const members = chart(people, "hours", { members: 5 }, "high", 10080)
  assert.equal(members.title, "呼吸照護組　上班工時")
  assert.deepEqual(members.rows.map((row) => [hoursText(row.value!), row.bars[0].series, row.note]), [
    ["168", "main", ""], ["152", "main", ""], ["50", "hourly", ""], ["40", "main", "11/20 到職"]])
  assert.deepEqual(members.rows[1].detail, [["班表工時", "160 小時"], ["已核准請假", "8 小時"], ["與行事曆工時相差", "-16 小時"]])
  assert.deepEqual(members.leftOut.map((item) => item.reason), ["長假"])
  assert.deepEqual(members.references.map((line) => line.label), ["單位平均 160", "行事曆工時 168"])
  assert.deepEqual(members.legend.map((item) => item.label), ["正職", "計時（不列入平均）"])
  // Without the calendar there is nothing to compare with.
  assert.deepEqual(chart(people, "hours", { members: 6 }).references, [])
  assert.deepEqual(chart(people, "hours", { members: 6 }).rows[0].detail.length, 2)
})

test("lateness is averaged over the people whose punches were judged", () => {
  const people = [
    person(5, { judged: 20, lateCount: 3, lateMinutes: 90 }), person(5, { judged: 18 }),
    person(5, { punch: "exempt" }), person(5, { punch: "none" }), person(5), person(6),
  ]
  const whole = chart(people, "late")
  assert.deepEqual(whole.rows.map((row) => [row.name, row.value, row.note]), [["呼吸照護組", 45, "2 人・遲到 3 次"]])
  assert.deepEqual(whole.rows[0].detail, [["遲到次數", "3 次"], ["遲到合計", "90 分鐘"], ["平均每次", "30 分鐘"]])
  assert.deepEqual([whole.leftOutTitle, whole.leftOutCount], ["沒有可判定的打卡的單位", "1 個"])
  assert.deepEqual(labels(whole.summary), ["全院平均 45", "遲到 3", "列入 2"])
  const members = chart(people, "late", { unit: 5 })
  assert.deepEqual(members.rows.map((row) => row.note), ["遲到 3 次", "沒有遲到"])
  assert.deepEqual(members.leftOut.map((item) => item.reason), ["免打卡", "未設定打卡帳號", "沒有可判定的打卡"])
  assert.equal(valueText(members.rows[0].value!, members.unit), "90 分鐘")
})

test("overtime is averaged over everyone and split by what it is exchanged for", () => {
  const people = [person(5, { overtimeComp: 120, overtimePay: 60 }), person(5), person(6)]
  const whole = chart(people, "overtime")
  assert.deepEqual(whole.rows.map((row) => [row.name, row.value, row.note, row.bars.map((bar) => bar.minutes)]), [
    ["呼吸照護組", 90, "2 人・1 人有加班", [60, 30]], ["門診組", 0, "1 人・沒有加班", [0, 0]]])
  assert.deepEqual(whole.rows[0].detail, [["補休", "1 小時"], ["加班費", "0.5 小時"]])
  assert.deepEqual(whole.legend.map((item) => item.label), ["補休", "加班費"])
  assert.equal(whole.leftOut.length, 0)
})

test("what is left goes by today's unit, 特休 without an opening balance is not a zero", () => {
  const people = [
    person(6, {}, { balance: { unitId: 5, annualMinutes: 960, compMinutes: 60 } }),
    person(5, null, { balance: { unitId: 5, annualMinutes: null, compMinutes: 180 } }),
    person(6, {}, { balance: { unitId: 6, annualMinutes: null, compMinutes: 600 } }), person(9, {}, { balance: null }),
  ]
  const whole = chart(people, "balance")
  assert.deepEqual(whole.rows.map((row) => [row.name, row.note, row.bars.map((bar) => bar.minutes)]), [
    ["呼吸照護組", "2 人・特休未設定 1 人", [960, 120]], ["門診組", "1 人・特休未設定 1 人", [null, 600]]])
  assert.deepEqual(chart(people, "balance", {}, "comp").rows.map((row) => row.name), ["門診組", "呼吸照護組"])
  assert.deepEqual(whole.rows[1].detail, [["特休", "未設定"], ["補休", "10 小時"]])
  assert.deepEqual(labels(whole.summary), ["特休平均 16", "補休平均 4.7"])
  assert.equal(whole.rule, "截至今天（2026/12/25），不隨月份改變。特休與補休分開計算。點選單位查看每位同仁。")
  // Never one figure for both, so no line for the average either.
  assert.deepEqual(chart(people, "balance", { members: 5 }).references, [])
})

test("a unit brings those below it, and its bar counts its own people alone", () => {
  const people = [person(1, { overtimeComp: 60 }), person(3, { overtimeComp: 30 }), person(5, { overtimeComp: 240 }), person(6, { overtimeComp: 120 })]
  assert.deepEqual(chart(people, "overtime", { unit: 3 }).rows.map((row) => row.name), ["呼吸照護組", "門診組", "護理部"])
  assert.deepEqual(chart(people, "overtime", { unit: 3 }, "order").rows.map((row) => [row.name, row.value]), [["護理部", 30], ["呼吸照護組", 240], ["門診組", 120]])
  assert.deepEqual(labels(chart(people, "overtime", { unit: 3 }).summary), ["平均 2.2", "列入 3"])
  assert.equal(chart(people, "overtime", { unit: 3, members: 3 }).rows.length, 1)
  const none = chart(people, "hours", { unit: 9 })
  assert.deepEqual([none.rows.length, none.summary.length, none.empty], [0, 0, "這個月沒有生效班表。"])
})

test("the axis reaches the longest bar in a few round steps", () => {
  assert.deepEqual(axisTicks(168 * 60, 60).map((minutes) => minutes / 60), [0, 50, 100, 150, 200])
  assert.deepEqual(axisTicks(425, 1), [0, 100, 200, 300, 400, 500])
  assert.deepEqual(axisTicks(0, 60), [0, 60])
  assert.deepEqual(axisTicks(180, 60).at(-1), 180)
  for (let most = 1; most < 60000; most += 37) {
    const ticks = axisTicks(most, 60)
    assert.ok(ticks.length <= 7 && ticks.at(-1)! >= most, String(most))
  }
})
