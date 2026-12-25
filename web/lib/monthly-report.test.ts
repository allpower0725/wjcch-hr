import assert from "node:assert/strict"
import test from "node:test"
import { inflateRawSync } from "node:zlib"
import { featureForPath, monthlyReportFeature } from "./features"
import { buildReportExport, dutyColumns, dutyRanges, dutyTotal, orderGroups, parseReportQuery, reportQuery, reportTotals, restOf, serviceNote, shiftColumns, shiftTotal,
  timeRanges, type MonthlyReport, type PersonShift, type ReportPerson } from "./monthly-report"
import { reportExportFile } from "./monthly-report-xlsx"

const day = [{ start: 480, end: 720 }, { start: 780, end: 1020 }]
const through = [{ start: 480, end: 960 }]
const night = [{ start: 1200, end: 1920 }]
const on = (...days: number[]) => days.map((date) => `2026-11-${String(date).padStart(2, "0")}`)
const shift = (code: string, sort: number, times: PersonShift["times"], ...days: number[]): PersonShift =>
  ({ code, name: `${code}班`, sort, times, dates: on(...days) })
const person = (employeeId: number, fields: Partial<ReportPerson> = {}): ReportPerson => ({
  employeeId, employeeNo: `00${employeeId}`, name: `同仁${employeeId}`, joined: null, resigned: null,
  shifts: [], leave: [], annual: [], comp: [], off: [], blank: [], ...fields,
})
const unit = (id: number, name: string, depth = 1) => ({ id, name, parentId: depth ? 1 : null, depth })
const report = (fields: Partial<MonthlyReport> = {}): MonthlyReport => ({
  today: "2026-12-24", month: "2026-11", firstMonth: "2026-10", lastMonth: "2027-01", unitId: null,
  units: [unit(1, "護理部", 0), unit(7, "病房組"), unit(3, "門診組")], groups: [], unrostered: [], ...fields,
})

test("a unit's columns are the codes it worked, by its shift order, with every set of times", () => {
  const people = [
    person(1, { shifts: [shift("D", 2, day, 1), shift("N8", 1, night, 2, 3)] }),
    person(2, { shifts: [shift("D", 2, through, 4, 5), shift("A", 2, day, 6)] }),
  ]
  assert.deepEqual(shiftColumns(people).map(({ code, count, times }) => [code, count, times]), [
    ["N8", 2, [{ ranges: night, count: 2 }]],
    ["A", 1, [{ ranges: day, count: 1 }]],
    ["D", 3, [{ ranges: through, count: 2 }, { ranges: day, count: 1 }]],
  ])
  assert.deepEqual(shiftColumns([]), [])
})

test("times read as clock times, midnight as 24:00", () => {
  assert.deepEqual(timeRanges(day), ["08:00–12:00", "13:00–17:00"])
  assert.deepEqual(timeRanges([{ start: 960, end: 1440 }]), ["16:00–24:00"])
  assert.deepEqual(timeRanges(night), ["20:00–08:00"])
  assert.deepEqual(timeRanges([]), ["未設定時段"])
})

test("未排 has a column only where someone has such a day", () => {
  assert.deepEqual(restOf([person(1)]).map(([, label]) => label), ["休假", "特休", "補休", "請假"])
  assert.deepEqual(restOf([person(1), person(2, { blank: on(1) })]).map(([kind]) => kind).at(-1), "blank")
})

test("the units follow the hospital's order and are added up", () => {
  const first = person(1, { shifts: [shift("A", 1, day, 1, 2), shift("A", 1, through, 3)], leave: [{ date: on(4)[0], types: ["sick"] }] })
  const groups = [{ unitId: 9, unit: "停用組", people: [person(3)] }, { unitId: 3, unit: "門診組", people: [person(2)] },
    { unitId: 7, unit: "病房組", people: [first] }]
  assert.deepEqual(orderGroups(report({ groups })).map((group) => group.unitId), [7, 3, 9])
  assert.equal(shiftTotal(first), 3)
  assert.deepEqual(reportTotals(groups), { people: 3, shifts: 3, leave: 1, duties: 0 })
})

const nextMorning = [{ start: 1440, end: 1920 }]
const sameMorning = [{ start: 0, end: 480 }]

test("值班 is counted beside the shifts, by its name and with its day", () => {
  assert.deepEqual(dutyRanges(nextMorning), ["次日 00:00–08:00"])
  assert.deepEqual(dutyRanges([{ start: 1440, end: 2880 }, { start: 960, end: 1440 }, { start: 1200, end: 1920 }]),
    ["次日 00:00–24:00", "16:00–24:00", "20:00–08:00"])
  const first = person(1, { shifts: [shift("B", 1, day, 1, 2)], duties: [shift("DUTY", 3, nextMorning, 1, 2, 5), shift("DUTY", 3, sameMorning, 6)] })
  const second = person(2, { duties: [shift("ON2", 4, nextMorning, 3)] })
  assert.deepEqual(dutyColumns([first, second, person(3)]).map(({ code, count, times }) => [code, count, times]), [
    // The same hours of another day are not the same times.
    ["DUTY", 4, [{ ranges: nextMorning, count: 3 }, { ranges: sameMorning, count: 1 }]], ["ON2", 1, [{ ranges: nextMorning, count: 1 }]]])
  assert.deepEqual(dutyColumns([person(3)]), [])
  assert.deepEqual([shiftTotal(first), dutyTotal(first), dutyTotal(person(3))], [2, 4, 0])
  assert.deepEqual(reportTotals([{ unitId: 7, unit: "病房組", people: [first, second] }]), { people: 2, shifts: 2, leave: 0, duties: 5 })
})

test("someone who came or left during the month is marked", () => {
  assert.equal(serviceNote({ joined: null, resigned: null }), "")
  assert.equal(serviceNote({ joined: "2026-11-05", resigned: "2026-11-20" }), "11/5 到職、11/20 離職")
})

test("addresses outside the page's are refused, and this month stays out of its own", () => {
  const today = "2026-12-24"
  const first = { month: "2026-12", unit: null, view: "charts", metric: "hours", members: null }
  assert.deepEqual(parseReportQuery({}, today), first)
  assert.deepEqual(parseReportQuery({ month: "2026-11", unit: "7" }, today), { ...first, month: "2026-11", unit: 7 })
  assert.deepEqual(parseReportQuery({ view: "shifts", item: "late", members: "3" }, today), { ...first, view: "shifts", metric: "late", members: 3 })
  for (const query of [{ month: "2026-13" }, { month: "" }, { month: ["2026-11"] }, { unit: "0" }, { unit: "x" }, { unit: "2147483648" }, { unit: ["1"] }]) {
    assert.equal(parseReportQuery(query, today), undefined, JSON.stringify(query))
  }
  assert.equal(reportQuery({ month: "2026-12", unit: null, today }), "")
  assert.equal(reportQuery({ month: "2026-11", unit: 7, today }), "?month=2026-11&unit=7")
  assert.equal(reportQuery({ month: "2026-12", unit: 7, today, metric: "late", members: 3 }), "?unit=7&item=late&members=3")
  // 班別統計 has neither.
  assert.equal(reportQuery({ month: "2026-12", unit: 7, today, view: "shifts", metric: "late", members: 3 }), "?view=shifts&unit=7")
})

test("月報與月結 is a management service", () => {
  assert.equal(featureForPath("/monthly-report"), monthlyReportFeature)
  assert.deepEqual([monthlyReportFeature.title, monthlyReportFeature.group], ["月報與月結", "management"])
})

const groups = [{ unitId: 7, unit: "病房組", people: [
  person(1, { shifts: [shift("D", 2, day, 1), shift("D", 2, through, 2, 3)], off: on(4, 5) }),
  person(2, { shifts: [shift("N8", 3, night, 1)], resigned: "2026-11-20", blank: on(2) }),
] }]

test("the file has a sheet for each unit with what the page shows", () => {
  const { sheets, fileName, asciiName, note } = buildReportExport(report({ groups }))
  assert.equal(fileName, "班別統計_全院_202611.xlsx")
  assert.equal(asciiName, "shift-report-202611.xlsx")
  assert.equal(note, "依已生效班表計算，資料日期 2026-12-24")
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].title, "病房組 2026 年 11 月班別統計")
  assert.deepEqual(sheets[0].rows.map(({ employeeNo, codes, total, rest, note: remark }) => [employeeNo, codes, total, rest, remark]), [
    ["001", [3, 0], 3, [2, 0, 0, 0, 0], ""], ["002", [0, 1], 1, [0, 0, 0, 0, 1], "11/20 離職"]])
  assert.equal(buildReportExport(report({ groups, unitId: 7 })).fileName, "班別統計_病房組_202611.xlsx")
  assert.match(buildReportExport(report({ groups, month: "2026-12" })).note, /含尚未到的日期$/)
})

test("sheet names keep to what Excel accepts", () => {
  const long = "很長的單位名稱".repeat(6)
  const names = [long, long, "A/B:組?", "沒有生效班表", "''"].map((name, index) => ({ unitId: index + 10, unit: name, people: [person(index)] }))
  const { sheets, unrostered } = buildReportExport(report({ groups: names }))
  const used = [...sheets.map((sheet) => sheet.name), unrostered.name]
  assert.equal(new Set(used.map((name) => name.toLowerCase())).size, used.length)
  for (const name of used) assert.match(name, /^(?!')[^\\/?*[\]:]{1,31}(?<!')$/)
  assert.equal(unrostered.name, "沒有生效班表 (2)")
})

/** The parts of an .xlsx, read by its central directory. */
function unzip(file: Buffer) {
  const parts = new Map<string, string>()
  const end = file.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"))
  let at = file.readUInt32LE(end + 16)
  for (let left = file.readUInt16LE(end + 10); left > 0; left -= 1) {
    const [method, size, nameSize] = [file.readUInt16LE(at + 10), file.readUInt32LE(at + 20), file.readUInt16LE(at + 28)]
    const local = file.readUInt32LE(at + 42)
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28)
    const data = file.subarray(start, start + size)
    parts.set(file.toString("utf8", at + 46, at + 46 + nameSize), (method ? inflateRawSync(data) : data).toString("utf8"))
    at += 46 + nameSize + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32)
  }
  return parts
}

test("the file opens with the times under the codes and numbers as numbers", async () => {
  const away = { employeeId: 9, employeeNo: "009", name: "同仁9", unit: "門診組", onLeave: true, longLeave: false }
  const parts = unzip(await reportExportFile(buildReportExport(report({ groups, unrostered: [away] }))))
  const text = [...parts.values()].join("\n")
  assert.match(parts.get("xl/workbook.xml") ?? "", /name="病房組".*name="沒有生效班表"/s)
  for (const value of ["病房組 2026 年 11 月班別統計", "班數合計", "未排", "11/20 離職", "留職停薪", "（2 班）", "20:00–08:00"]) {
    assert.ok(text.includes(value), value)
  }
  const sheet = parts.get("xl/worksheets/sheet1.xml") ?? ""
  // D 3 班 and the unit's 4 班 in all.
  assert.match(sheet, /<c r="C6"[^>]*><v>3<\/v>/)
  assert.match(sheet, /<c r="E8"[^>]*><v>4<\/v>/)
})

test("the file has 值班 after the shifts in all, only for a unit that had any", async () => {
  const kept = [{ unitId: 7, unit: "病房組", people: [
    person(1, { shifts: [shift("D", 2, day, 1)], duties: [{ ...shift("DUTY", 3, nextMorning, 1, 2), name: "值班" }] }), person(2, { off: on(1) }),
  ] }, { unitId: 3, unit: "門診組", people: [person(4, { shifts: [shift("D", 2, day, 1)] })] }]
  const file = buildReportExport(report({ groups: kept }))
  assert.deepEqual(file.sheets.map(({ duties, rows }) => [duties.map(({ name }) => name), rows.map((row) => row.duties)]),
    [[["值班"], [[2], [0]]], [[], [[]]]])
  const parts = unzip(await reportExportFile(file))
  assert.ok([...parts.values()].join("\n").includes("次日 00:00–08:00"))
  const sheet = parts.get("xl/worksheets/sheet1.xml") ?? ""
  // 員工編號, 姓名, D, 班數合計, 值班: 2 for the first and in all, and then 休假.
  for (const [cell, value] of [["D6", 1], ["E6", 2], ["E7", 0], ["F7", 1], ["E8", 2]] as const) {
    assert.match(sheet, new RegExp(`<c r="${cell}"[^>]*><v>${value}</v>`), cell)
  }
  assert.doesNotMatch(parts.get("xl/worksheets/sheet2.xml") ?? "", /<c r="I6"/)
})
