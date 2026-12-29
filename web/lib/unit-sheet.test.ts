import assert from "node:assert/strict"
import test from "node:test"
import { parseApprovalPost } from "./roster-approval"
import type { RosterDay, RosterEntry, RosterShiftType } from "./roster-draft"
import {
  adjustedTimes, blankDates, dateRuns, differences, fromChanges, inOrder, leaveShortage, moved, noteGroups, noteList, parseSheetChanges, personTotals, sameEntry, sendProblem,
  sheetRows, shiftEntry, staffing, toChanges, unsavedCount, versionText, withEdits, type SheetPerson, type UnitSheet,
} from "./unit-sheet"
import { mergeSheet, openSheet, sheetReducer, stepCell } from "./unit-sheet-state"
import { sheetExport, sheetFileName } from "./unit-sheet-xlsx"

const shift = (id: number, code: string, kind: "work" | "off", ...defaults: [number, number][]) => ({
  id, code, name: `${code} 班`, kind, selectable: true, defaults: defaults.map(([start, end]) => ({ start, end })),
}) as unknown as RosterShiftType
const D = shift(1, "D", "work", [480, 960])
const A = shift(2, "A", "work", [480, 720], [780, 1020])
const N = shift(3, "N", "work", [1440, 1920])
const R = shift(4, "R", "off")
const AL = shift(5, "AL", "off")
const CL = shift(6, "CL", "off")
const shifts = [D, A, N, R, AL, CL]
const month = "2027-03"
const day = (employeeId: number, date: string, type: RosterShiftType): RosterDay => ({ employeeId, date: `${month}-${date}`, ...shiftEntry(type) }) as RosterDay
const person = (employeeId: number, more: Partial<SheetPerson> = {}): SheetPerson => ({
  employeeId, employeeNo: `T${employeeId}`, name: `合成${employeeId}`, source: "member", key: "k", status: "submitted",
  annualLeave: { set: true, openMinutes: 960 }, compLeave: { set: false, openMinutes: 480 }, ...more,
})
const sheet = (more: Partial<UnitSheet> = {}): UnitSheet => ({
  unit: { id: 1, name: "合成單位" } as UnitSheet["unit"], month, baseKey: "b", people: [person(1), person(2)],
  days: [day(1, "01", D), day(1, "02", R), day(2, "01", A)], previous: [], before: [], leaveDays: [], wholeLeaveDays: [], longLeaves: null, shifts, plan: null,
  version: null, effective: false, route: [],
  stage: { replaces: false, hospitalSender: false, needsHospitalAction: false, routeReason: null }, ...more,
})
const later = (entry: RosterEntry): RosterEntry => ({ ...entry, segments: entry.segments.map((segment) => ({ ...segment, start: "08:30" })) }) as RosterEntry

test("an edit back to what the sheet starts from is no edit", () => {
  const base = sheetRows(sheet().days)
  const cell = { employeeId: 1, date: "2027-03-01" }
  const edits = withEdits(new Map(), base, [{ ...cell, entry: shiftEntry(R) }])
  assert.equal(edits.get(1)?.size, 1)
  assert.equal(withEdits(edits, base, [{ ...cell, entry: shiftEntry(D) }]).size, 0)
  assert.equal(withEdits(new Map(), base, [{ employeeId: 2, date: "2027-03-09", entry: null }]).size, 0)
})

test("times set for the day show as adjusted, the shift's own do not", () => {
  assert.equal(adjustedTimes(shiftEntry(A), shifts), undefined)
  assert.equal(adjustedTimes(shiftEntry(N), shifts), undefined)
  assert.equal(adjustedTimes(shiftEntry(R), shifts), undefined)
  assert.deepEqual(adjustedTimes(later(shiftEntry(D)), shifts), [{ start: 510, end: 960 }])
})

test("changes come back from the server as the edits they were", () => {
  const base = sheetRows(sheet().days)
  const edits = withEdits(new Map(), base, [
    { employeeId: 1, date: "2027-03-01", entry: { ...later(shiftEntry(D)), note: "晚到" } as RosterEntry },
    { employeeId: 1, date: "2027-03-02", entry: null },
    { employeeId: 2, date: "2027-03-05", entry: shiftEntry(N) },
  ])
  const changes = toChanges(edits)
  assert.deepEqual(changes.map((change) => [change.employeeId, change.date.slice(8), change.kind, change.starts, change.ends]),
    [[1, "01", "work", [510], [960]], [1, "02", null, [], []], [2, "05", "work", [1440], [1920]]])
  assert.deepEqual(parseSheetChanges(changes, month), changes)
  assert.equal(unsavedCount(fromChanges(changes, sheet(), base), edits), 0)
  assert.equal(unsavedCount(edits, new Map()), 3)
  // Someone who left the unit since keeps no changes.
  assert.equal(fromChanges(changes, { people: [person(1)], shifts }, base).size, 1)
})

test("changes a page could not have made are refused", () => {
  const good = { employeeId: 1, date: "2027-03-01", kind: "work", code: "D", note: null, starts: [480], ends: [960] }
  assert.ok(parseSheetChanges([good], month))
  for (const bad of [{ ...good, date: "2027-04-01" }, { ...good, starts: [], ends: [] }, { ...good, starts: [960], ends: [480] },
    { ...good, kind: null }, { ...good, kind: "off" }, { ...good, employeeId: "1" }]) assert.equal(parseSheetChanges([bad], month), undefined)
  assert.equal(parseSheetChanges([good, good], month), undefined)
  assert.equal(parseSheetChanges("no", month), undefined)
})

test("the same card again keeps the day's own times; another shift brings its own", () => {
  const cell = { employeeId: 1, date: "2027-03-01" }
  let work = openSheet(sheet())
  work = sheetReducer(work, { type: "put", cells: [cell], entry: later(shiftEntry(D)), stroke: 1, exact: true })
  assert.equal(work.past.length, 1)
  assert.equal(sheetReducer(work, { type: "put", cells: [cell], entry: shiftEntry(D), stroke: 2 }), work)
  work = sheetReducer(work, { type: "put", cells: [cell], entry: shiftEntry(N), stroke: 3 })
  assert.ok(sameEntry(work.rows.get(1)?.get(cell.date), shiftEntry(N)))
})

test("one stroke is undone at once and leaves other people's rows alone", () => {
  let work = openSheet(sheet())
  const other = work.rows.get(2)
  for (const date of ["2027-03-04", "2027-03-05"]) {
    work = sheetReducer(work, { type: "put", cells: [{ employeeId: 1, date }], entry: shiftEntry(R), stroke: 7 })
  }
  assert.equal(work.rows.get(1)?.size, 4)
  assert.equal(work.rows.get(2), other)
  work = sheetReducer(work, { type: "undo" })
  assert.equal(work.rows.get(1)?.size, 2)
  assert.equal(work.edits.size, 0)
})

test("saving keeps the way back, and a new reading keeps what was changed on screen", () => {
  let work = openSheet(sheet())
  work = sheetReducer(work, { type: "put", cells: [{ employeeId: 2, date: "2027-03-08" }], entry: shiftEntry(D), stroke: 1 })
  work = sheetReducer(work, { type: "saved", edits: work.edits, revision: 1 })
  assert.equal(unsavedCount(work.edits, work.saved), 0)
  assert.equal(unsavedCount(sheetReducer(work, { type: "undo" }).edits, work.saved), 1)
  // Person 2 has sent the same shift for that day meanwhile, so it is no change any more.
  const read = sheet({ days: [day(2, "08", D)] })
  assert.equal(openSheet(read, mergeSheet(read, work).edits).edits.size, 0)
})

test("everything is taken back at once, as one step to undo", () => {
  let work = openSheet(sheet({ plan: { revision: 1, updatedAt: "2027-02-01T00:00:00Z", updatedBy: "合成主管",
    changes: toChanges(withEdits(new Map(), sheetRows(sheet().days), [{ employeeId: 2, date: "2027-03-08", entry: shiftEntry(D) }])) } }))
  assert.equal(sheetReducer(openSheet(sheet()), { type: "clear" }).past.length, 0)
  work = sheetReducer(work, { type: "put", cells: [{ employeeId: 1, date: "2027-03-04" }], entry: shiftEntry(R), stroke: 1 })
  const before = work.edits
  work = sheetReducer(work, { type: "clear" })
  assert.equal(work.edits.size, 0)
  for (const [id, row] of work.rows) assert.deepEqual(row, work.base.get(id) ?? new Map())
  // What was kept is only given up by saving.
  assert.deepEqual([work.saved.size, work.revision, unsavedCount(work.edits, work.saved)], [1, 1, 1])
  assert.equal(sheetReducer(work, { type: "undo" }).edits, before)
  assert.equal(unsavedCount(work.edits, sheetReducer(work, { type: "saved", edits: work.edits, revision: 0 }).saved), 0)
})

test("a new reading keeps what others saved, and names only the days both changed", () => {
  const put = (work: ReturnType<typeof openSheet>, employeeId: number, date: string, entry: RosterEntry | null) =>
    sheetReducer(work, { type: "put", cells: [{ employeeId, date: `${month}-${date}` }], entry, stroke: Number(date) })
  const keptBy = (work: ReturnType<typeof openSheet>, revision: number) =>
    sheet({ plan: { revision, changes: toChanges(work.edits), updatedAt: "2027-02-01T00:00:00Z", updatedBy: "合成主管" } })
  // Both start from a sheet with one change kept: 2 is off on the 5th.
  const start = keptBy(put(openSheet(sheet()), 2, "05", shiftEntry(R)), 1)
  const theirs = [["01", null], ["06", shiftEntry(D)], ["07", shiftEntry(A)], ["08", shiftEntry(N)]] as const
  const read = keptBy(put(theirs.reduce((work, [date, entry]) => put(work, 1, date, entry), openSheet(start)), 2, "05", null), 2)
  // Here: the same on the 7th, another shift on the 8th, and the 9th, which nobody else touched.
  const mine = put(put(put(openSheet(start), 1, "07", shiftEntry(A)), 1, "08", shiftEntry(R)), 1, "09", shiftEntry(D))
  const merged = mergeSheet(read, mine)
  assert.equal(merged.taken, 3)
  assert.deepEqual(merged.clashes.map(({ employeeId, date, mine, theirs }) => [employeeId, date.slice(8), mine?.code, theirs?.code]), [[1, "08", "R", "N"]])
  const work = openSheet(read, merged.edits)
  const codes = (now: typeof work) => ["01", "06", "07", "08", "09"].map((date) => now.rows.get(1)?.get(`${month}-${date}`)?.code)
  assert.deepEqual(codes(work), [undefined, "D", "A", "R", "D"])
  // What the other cleared stays cleared, though it was on screen as a kept change.
  assert.equal(work.rows.get(2)?.has("2027-03-05"), false)
  assert.equal(unsavedCount(work.edits, work.saved), 2)
  // Theirs instead, which 復原 takes back.
  const taken = sheetReducer(work, { type: "set", stroke: 99, cells: merged.clashes.map(({ theirs, ...cell }) => ({ ...cell, entry: theirs })) })
  assert.equal(codes(taken)[3], "N")
  assert.equal(unsavedCount(taken.edits, taken.saved), 1)
  assert.equal(codes(sheetReducer(taken, { type: "undo" }))[3], "R")
})

test("a roster sent meanwhile is kept under what was changed on screen, without people who left", () => {
  let work = openSheet(sheet())
  work = sheetReducer(work, { type: "put", cells: [{ employeeId: 1, date: "2027-03-01" }, { employeeId: 2, date: "2027-03-01" }], entry: shiftEntry(R), stroke: 1 })
  const read = sheet({ people: [person(1), person(3)], days: [day(1, "01", D), day(1, "02", N), day(3, "04", D)] })
  const merged = mergeSheet(read, work)
  assert.deepEqual([merged.taken, merged.clashes], [2, []])
  assert.deepEqual(toChanges(merged.edits).map((change) => [change.employeeId, change.date, change.code]), [[1, "2027-03-01", "R"]])
})

test("休假 leaves 特休 and 補休 out, and those two are counted down apart", () => {
  const row = sheetRows([day(1, "01", D), day(1, "02", R), day(1, "03", AL), day(1, "04", CL), day(1, "05", CL)]).get(1)!
  assert.deepEqual(personTotals(person(1), row, month, null), { off: 1, workMinutes: 480, annual: 480, comp: -480 })
  assert.equal(personTotals(person(1, { annualLeave: { set: false } }), row, month, null).annual, undefined)
})

test("特休 and 補休 take a day only while one is left, 特休 only once it is set", () => {
  const short = (code: string, days: RosterDay[], more: Partial<SheetPerson> = {}) =>
    leaveShortage(person(1, more), sheetRows([day(1, "01", D), ...days]).get(1)!, code, month, null)
  assert.equal(short("AL", [day(1, "03", AL)]), undefined)
  assert.deepEqual(short("AL", [day(1, "03", AL), day(1, "04", AL)]), { unset: false, message: "特休可用 0 小時，不足一天。" })
  assert.deepEqual(short("AL", [], { annualLeave: { set: false } }), { unset: true, message: "尚未設定特休起始餘額，請洽人事。" })
  // 補休 is earned by overtime, so it needs no opening balance.
  assert.equal(short("CL", []), undefined)
  assert.deepEqual(short("CL", [], { compLeave: { openMinutes: 450 } }), { unset: false, message: "補休可用 7.5 小時，不足一天。" })
  assert.equal(short("R", [], { annualLeave: { set: false } }), undefined)
})

test("staffing is the fewest people on at once, with the night shift that began the day before", () => {
  const rows = sheetRows([day(1, "01", D), day(2, "01", A), day(1, "02", N)])
  const [daytime, , night] = staffing(rows, sheet())
  assert.deepEqual(daytime.slice(0, 2), [2, 0])
  assert.deepEqual(night.slice(0, 3), [0, 0, 1])
  // The hour off at noon leaves the day shift as it is; a break of three hours does not.
  assert.equal(staffing(sheetRows([day(1, "03", A)]), sheet())[0][2], 1)
  assert.equal(staffing(sheetRows([day(1, "03", shift(9, "S", "work", [480, 720], [900, 1200]))]), sheet())[0][2], 0)
  const before = [{ ...day(1, "01", N), date: "2027-02-28" }]
  assert.equal(staffing(rows, sheet({ before }))[2][0], 1)
})

test("leave of a whole shift staffs nothing, the night before the month included", () => {
  const rows = sheetRows([day(1, "01", D), day(2, "01", A), day(1, "02", N), day(2, "02", D), day(1, "04", R)])
  const before = [{ ...day(1, "01", N), date: "2027-02-28" }, { ...day(2, "01", N), date: "2027-02-28" }]
  const wholeLeaveDays = [{ employeeId: 1, date: "2027-02-28" }, { employeeId: 1, date: `${month}-01` }, { employeeId: 1, date: `${month}-02` }]
  const [daytime, , night] = staffing(rows, sheet({ before, wholeLeaveDays }))
  assert.deepEqual(daytime.slice(0, 2), [1, 1])
  assert.deepEqual(night.slice(0, 3), [1, 0, 0])
  assert.deepEqual(staffing(rows, sheet({ before }))[2].slice(0, 3), [2, 0, 1])
  // The hours planned stay as they are.
  assert.equal(personTotals(person(1), rows.get(1)!, month, null).workMinutes, 960)
})

test("blank days leave 長假 out and read as runs", () => {
  const row = sheetRows([day(1, "04", D)]).get(1)!
  const blank = blankDates(row, 1, month, null)
  assert.equal(blank.length, 30)
  assert.equal(dateRuns(blank), "3/1–3/3、3/5–3/31")
  assert.equal(dateRuns(["2027-03-02"]), "3/2")
})

test("differences follow the sheet's order and skip people without any", () => {
  const before = sheetRows(sheet().days)
  const after = new Map(before).set(2, new Map([["2027-03-01", shiftEntry(R)]]))
  const found = differences(sheet().people, before, after, month)
  assert.deepEqual(found.map((item) => [item.person.employeeId, item.days.length]), [[2, 1]])
})

test("the same roster is not sent twice", () => {
  const settled = [person(1, { source: "effective" }), person(2, { source: "effective" })]
  const rows = openSheet(sheet()).rows
  assert.equal(sendProblem(sheet(), new Map(), rows), undefined)
  assert.match(sendProblem(sheet({ people: settled, effective: true }), new Map(), rows)!, /不需要送出/)
  assert.match(sendProblem(sheet({ days: [] }), new Map(), new Map())!, /至少一筆/)
  const edits = withEdits(new Map(), sheetRows(sheet().days), [{ employeeId: 1, date: "2027-03-09", entry: shiftEntry(D) }])
  assert.equal(sendProblem(sheet({ people: settled, effective: true }), edits, rows), undefined)
})

test("the line under the title tells which roster is shown", () => {
  assert.deepEqual(versionText(sheet({ people: [person(1), person(2, { source: "none" }), person(3, { status: "leave", source: "none" })] })),
    { status: "unsent", title: "尚未送簽", force: false, detail: "同仁已送出 1／2 人" })
  const version = { caseId: "1", status: "submitted", sent: 2, submittedAt: "2027-03-01T01:30:00Z", submittedBy: "甲", waitingFor: "乙", returned: null }
  assert.deepEqual(versionText(sheet({ version, people: [person(1, { source: "case" })] })), { status: "waiting", title: "簽核中", force: false, detail: "第 2 次送出，等乙簽核・3/1\u00a009:30" })
  assert.equal(versionText(sheet({ version: { ...version, waitingFor: null } })).detail, "第 2 次送出，等待簽核人分派・3/1\u00a009:30・另有 2 人之後送出")
})

test("only a roster in force is marked as live", () => {
  assert.deepEqual(versionText(sheet({ effective: true, people: [person(1, { source: "effective" })] })),
    { status: "live", title: "已生效的班表", force: false, detail: "出勤依此班表計算" })
  assert.equal(versionText(sheet()).status, "unsent")
})

test("a roster sent back, taken back or waiting tells that the one before stays in force", () => {
  const version = { caseId: "1", status: "returned", sent: 2, submittedAt: "2027-03-01T01:30:00Z", submittedBy: "甲", waitingFor: null,
    returned: { by: "乙", reason: "小夜人力不足", at: "2027-03-01T02:00:00Z" } }
  const people = [person(1, { source: "case" }), person(2)]
  assert.deepEqual(versionText(sheet({ version, effective: true, people })), { status: "returned", title: "已退回", force: true,
    detail: "乙：小夜人力不足・另有 1 人之後送出" })
  assert.equal(versionText(sheet({ version, people })).force, false)
  assert.deepEqual(versionText(sheet({ version: { ...version, returned: null }, people: [person(1, { source: "case" })] })).detail, "調整後可重新送出")
  const status = (value: string) => { const { status, force } = versionText(sheet({ version: { ...version, status: value }, effective: true })); return [status, force] }
  assert.deepEqual([status("submitted"), status("withdrawn"), status("effective")], [["waiting", true], ["taken", true], ["live", false]])
})

test("匯出 Excel holds what the screen shows, changes not saved included", () => {
  const people = [person(2), person(1, { annualLeave: { set: false, openMinutes: 0 } })]
  const base = sheet({ people })
  const reference = sheetRows(base.days)
  const adjusted = { ...shiftEntry(A), segments: shiftEntry(shift(9, "X", "work", [420, 720], [780, 1020])).segments, note: "支援門診" } as RosterEntry
  const rows = new Map([[1, new Map(reference.get(1)).set(`${month}-02`, shiftEntry(AL))],
    [2, new Map(reference.get(2)).set(`${month}-01`, adjusted).set(`${month}-03`, shiftEntry(CL))]])
  const { data, options } = sheetExport({ sheet: base, people: [{ person: people[0], badge: "退回" }, { person: people[1] }], rows, reference,
    calendar: { daysOff: 9, holidays: [{ date: `${month}-01`, title: "補假" }] }, counts: staffing(rows, base),
    short: new Map([[`0/${month}-02`, "缺 1 人"]]), offGaps: new Map([[1, -2]]), notes: ["已生效的班表", "2 人・未排 58 格"], at: "2027-03-01T09:30" })
  type Styled = { value?: unknown; backgroundColor?: string; borderStyle?: string } | null
  const at = (row: number, column: number) => (data[row] as Styled[])[column]
  const texts = data.map((row) => (row as Styled[]).map((cell) => cell?.value))
  assert.deepEqual(texts.slice(0, 3).map((row) => row[0]),
    ["合成單位　2027年3月　全單位班表", "已生效的班表・2 人・未排 58 格", "下載時間 2027/03/01 09:30"])
  assert.deepEqual([texts[3][0], texts[3][1], texts[3][31], texts[3][32]], ["人員", "1\n一", "31\n三", "休假\n天"])
  // People keep the order and badge of the screen; changed days get the thick edge.
  assert.deepEqual(texts[4].slice(0, 4), ["合成2（退回）", "A", undefined, "補"])
  assert.deepEqual(texts[5].slice(0, 4), ["合成1", "D", "特", undefined])
  assert.deepEqual([at(4, 1), at(4, 2), at(5, 1), at(5, 2)].map((cell) => cell?.borderStyle), ["thick", "thin", "thin", "thick"])
  assert.deepEqual(texts[5].slice(-4), ["0/9", 8, "未設定", 8])
  assert.equal(at(5, 32)?.backgroundColor, "#FCECEB")
  assert.deepEqual([texts[6][0], at(6, 1)?.backgroundColor, at(6, 2)?.backgroundColor], ["白天 08–16", "#F0F6FD", "#FCECEB"])
  const below = texts.slice(9).map((row) => row.filter((value) => value !== undefined))
  assert.deepEqual(below, [[], ["班別時段"], ["D", "08:00–16:00"], ["A", "08:00–12:00、13:00–17:00"], ["N", "次日 00:00–08:00"],
    [], ["微調時段與備註"], ["合成2", "3/1（一）　A　07:00–12:00、13:00–17:00　支援門診"]])
  // Every row fills the same columns, or merged cells would shift.
  assert.ok(data.every((row) => !row?.length || (row as Styled[]).length === 36 || (row as Styled[]).length === 32))
  assert.equal(options.columns?.length, 36)
  assert.equal(sheetFileName({ unit: { id: 1, name: "3A/3B 病房" } as UnitSheet["unit"], month }), "全單位班表_3A_3B 病房_202703.xlsx")
})

test("匯出 Excel marks leave of a whole shift under the shift", () => {
  const people = [person(1), person(2)]
  const base = sheet({ people, wholeLeaveDays: [{ employeeId: 1, date: `${month}-01` }, { employeeId: 1, date: `${month}-02` }] })
  const rows = sheetRows(base.days)
  const { data } = sheetExport({ sheet: base, people: people.map((item) => ({ person: item })), rows, reference: rows, calendar: null,
    counts: staffing(rows, base), short: new Map(), offGaps: new Map(), notes: [], at: "2027-03-01T09:30" })
  const row = (index: number) => data[index] as ({ value?: unknown; height?: number } | null)[]
  assert.deepEqual(row(4).slice(1, 3).map((cell) => cell?.value), ["D\n休", "休"])
  assert.deepEqual([row(4)[0]?.height, row(5)[0]?.height, row(5)[1]?.value], [34, 22, "A"])
  assert.equal(row(6)[1]?.value, 1)
})

test("the unit's own order puts newcomers last", () => {
  assert.deepEqual(inOrder([person(1), person(2), person(3)], [3, 1]).map((item) => item.employeeId), [3, 1, 2])
  assert.deepEqual(moved([1, 2, 3], 0, 2), [2, 3, 1])
  assert.deepEqual(moved([1, 2, 3], 2, 0), [3, 1, 2])
})

test("a note names up to three items, and of more tells the number and keeps the whole list", () => {
  assert.equal(noteList([], "值班請改派"), undefined)
  const few = noteGroups([["甲", "12/3"], ["乙", "12/4"], ["甲", "12/7"]])
  assert.deepEqual(few, [["甲", ["12/3", "12/7"]], ["乙", ["12/4"]]])
  assert.deepEqual(noteList(few, "值班請改派", { total: "2 人 3 天", after: "已請假" }),
    { title: "值班請改派", detail: "甲 12/3、12/7；乙 12/4 已請假", full: "值班請改派：甲 12/3、12/7；乙 12/4 已請假" })
  const many = noteGroups([["甲", "12/3"], ["甲", "12/7"], ["甲", "12/9"], ["乙", "12/4"]])
  assert.deepEqual(noteList(many, "值班請改派", { total: "2 人 4 天", after: "已請假" }),
    { title: "值班請改派", detail: "2 人 4 天 已請假", full: "值班請改派：甲 12/3、12/7、12/9；乙 12/4 已請假", list: many })
  assert.equal(noteList(many, "人力不足 4 處")?.detail, "")
})

test("requests of 全單位排班 are read strictly", () => {
  const key = "0123456789abcdef0123456789abcdef"
  const send = { action: "unitSend", unitId: 1, month, baseKey: key, changes: [] }
  assert.deepEqual(parseApprovalPost({ ...send, revision: 3 }), { ...send, revision: 3, hospitalAction: undefined })
  assert.equal(parseApprovalPost({ ...send, revision: -1 }), undefined)
  assert.ok(parseApprovalPost(send))
  assert.ok(parseApprovalPost({ ...send, hospitalAction: "notify" }))
  assert.equal(parseApprovalPost({ ...send, baseKey: "x" }), undefined)
  assert.ok(parseApprovalPost({ action: "unitSave", unitId: 1, month, revision: 0, changes: [], keys: { 1: key } }))
  assert.equal(parseApprovalPost({ action: "unitSave", unitId: 1, month, revision: -1, changes: [], keys: {} }), undefined)
  assert.ok(parseApprovalPost({ action: "unitOrder", unitId: 1, month, employeeIds: [2, 1] }))
  assert.equal(parseApprovalPost({ action: "unitOrder", unitId: 1, month, employeeIds: [2, 2] }), undefined)
})

test("keys lead from cell to cell and stop at the edges", () => {
  const dates = ["2027-01-01", "2027-01-02", "2027-01-03"]
  const step = (key: string, employeeId: number, date: string) => {
    const next = stepCell(key, { employeeId, date }, [7, 3], dates)
    return next && [next.employeeId, next.date]
  }
  assert.deepEqual(step("ArrowRight", 7, "2027-01-01"), [7, "2027-01-02"])
  assert.deepEqual(step("ArrowDown", 7, "2027-01-02"), [3, "2027-01-02"])
  assert.deepEqual(step("ArrowUp", 7, "2027-01-02"), [7, "2027-01-02"])
  assert.deepEqual(step("ArrowRight", 3, "2027-01-03"), [3, "2027-01-03"])
  assert.deepEqual(step("End", 3, "2027-01-01"), [3, "2027-01-03"])
  assert.deepEqual(step("Home", 3, "2027-01-02"), [3, "2027-01-01"])
  assert.equal(step("toString", 3, "2027-01-02"), undefined)
})
