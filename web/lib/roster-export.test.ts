import assert from "node:assert/strict"
import test from "node:test"

import { strFromU8, unzipSync } from "fflate"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import { buildRosterExport } from "./roster-export"
import { rosterExportFile } from "./roster-export-xlsx"

const shift = (id: number, code: string, name: string, kind: "work" | "off" = "work",
  defaults = [{ start: 480, end: 960 }]): RosterShiftType => ({
  id, code, name, kind, legacy: false, departmentId: kind === "work" ? 7 : null, selectable: true, note: null,
  defaults: kind === "off" ? [] : defaults,
})

const shifts = [shift(10, "D", "日班"), shift(11, "N8", "N8", "work", [{ start: 960, end: 1920 }]), shift(1, "R", "例假", "off")]

const work = (employeeId: number, date: string, code: string, shiftId: number, start: string, end: string,
  endNextDay = false, effective = true): RosterDay => ({
  employeeId, date, code, shiftId, note: "private", kind: "work", effective,
  segments: [{ start, end, startNextDay: false, endNextDay }],
})

const people = [{ employeeId: 1, name: "王小明", jobTitle: null }, { employeeId: 2, name: "李小華", jobTitle: "護理師" }]

const days: RosterDay[] = [
  work(1, "2026-12-01", "D", 10, "08:00", "16:00"),
  work(2, "2026-12-01", "N8", 11, "16:00", "08:00", true),
  work(1, "2026-12-02", "D", 10, "09:00", "17:00"),
  { employeeId: 2, date: "2026-12-02", code: "R", shiftId: 1, note: null, kind: "off", segments: [], effective: true },
  work(1, "2026-12-03", "D", 10, "08:00", "16:00", false, false),
  work(1, "2026-11-30", "D", 10, "08:00", "16:00"),
  work(3, "2026-12-04", "D", 10, "08:00", "16:00"),
]

const model = () => buildRosterExport({
  unitName: "病房組/A", month: "2026-12", people, days, shifts, generatedAt: new Date("2026-12-07T02:30:00Z"),
})

test("buildRosterExport lists every date of the month and only effective shift names", () => {
  const roster = model()
  assert.equal(roster.title, "病房組/A 2026 年 12 月班表（僅含已生效班表）")
  assert.equal(roster.generatedAt, "下載時間：2026-12-07 10:30")
  assert.deepEqual(roster.columns, ["王小明", "李小華"])
  assert.equal(roster.rows.length, 31)
  assert.deepEqual(roster.rows.slice(0, 3).map((row) => [row.label, row.weekday, row.weekend, row.cells]), [
    ["12/1", "二", false, ["日班", "N8"]],
    ["12/2", "三", false, ["日班", "例假"]],
    ["12/3", "四", false, [null, null]],
  ])
  assert.equal(roster.rows[4].weekend, true)
  assert.ok(roster.rows.every((row) => row.cells.length === 2))
})

test("buildRosterExport explains each name and time combination used in the month", () => {
  assert.deepEqual(model().legend, [
    { name: "日班", times: "08:00–16:00" },
    { name: "日班", times: "09:00–17:00" },
    { name: "N8", times: "16:00–次日 08:00" },
    { name: "例假", times: "—" },
  ])
})

test("buildRosterExport names the file after the unit and month without unsafe characters", () => {
  assert.equal(model().fileName, "病房組-A_2026-12_班表.xlsx")
})

test("rosterExportFile writes the table and the legend into one sheet", async () => {
  const files = unzipSync(new Uint8Array(await rosterExportFile(model())))
  const xml = Object.entries(files).filter(([name]) => name.startsWith("xl/")).map(([, data]) => strFromU8(data)).join("\n")
  for (const text of ["病房組/A 2026 年 12 月班表", "王小明", "李小華", "日班", "N8", "例假", "班別對照表", "16:00–次日 08:00"]) {
    assert.ok(xml.includes(text), text)
  }
  assert.ok(!xml.includes("private"))
})
