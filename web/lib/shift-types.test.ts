import assert from "node:assert/strict"
import test from "node:test"

import { parseShiftTypeRequest, shiftTypeTitle } from "./shift-types"

const create = { action: "create", unitId: 5, code: "P:6-10", name: "P:6-10", note: null, starts: [1080], ends: [1320] }

test("accepts a valid create request and trims the text fields", () => {
  assert.deepEqual(parseShiftTypeRequest(create), create)
  assert.deepEqual(parseShiftTypeRequest({ ...create, unitId: null, name: " 日班 ", note: "  " }),
    { ...create, unitId: null, name: "日班", note: null })
  assert.deepEqual(parseShiftTypeRequest({ ...create, starts: [840, 480], ends: [1080, 720] }),
    { ...create, starts: [480, 840], ends: [720, 1080] })
})

test("rejects bad codes, names, notes and segments", () => {
  for (const change of [
    { code: "6-10" }, { code: "d8" }, { code: "ABCDEFGHIJKLM" }, { name: "" }, { name: "班".repeat(21) },
    { note: "註".repeat(101) }, { note: 3 }, { starts: [480, 600], ends: [720, 900] },
    { starts: [0, 100, 200, 300, 400], ends: [50, 150, 250, 350, 450] }, { starts: [0], ends: [2880] },
    { starts: [600], ends: [600] }, { starts: [], ends: [] }, { starts: [480.5], ends: [960] }, { unitId: 0 },
  ]) assert.equal(parseShiftTypeRequest({ ...create, ...change }), undefined, JSON.stringify(change))
})

test("requires the id and revision for changes to an existing shift", () => {
  const update = { action: "update", id: 9, revision: 2, name: "日班", note: "中間需打卡", starts: [480], ends: [960] }
  assert.deepEqual(parseShiftTypeRequest(update), update)
  assert.equal(parseShiftTypeRequest({ ...update, revision: undefined }), undefined)
  assert.deepEqual(parseShiftTypeRequest({ action: "setActive", id: 9, revision: 0, active: false }),
    { action: "setActive", id: 9, revision: 0, active: false })
  assert.equal(parseShiftTypeRequest({ action: "setActive", id: 9, active: false }), undefined)
  assert.deepEqual(parseShiftTypeRequest({ action: "move", id: 9, revision: 1, direction: "up" }),
    { action: "move", id: 9, revision: 1, direction: "up" })
  assert.equal(parseShiftTypeRequest({ action: "move", id: 9, revision: 1, direction: "left" }), undefined)
})

test("unit actions need a unit id and unknown actions are rejected", () => {
  assert.deepEqual(parseShiftTypeRequest({ action: "copyDefault", unitId: 5 }), { action: "copyDefault", unitId: 5 })
  assert.deepEqual(parseShiftTypeRequest({ action: "revertDefault", unitId: 5 }), { action: "revertDefault", unitId: 5 })
  assert.equal(parseShiftTypeRequest({ action: "copyDefault", unitId: null }), undefined)
  assert.equal(parseShiftTypeRequest({ action: "delete", id: 1 }), undefined)
  assert.equal(parseShiftTypeRequest(null), undefined)
})

test("shiftTypeTitle matches the roster editor's title rule", () => {
  assert.equal(shiftTypeTitle({ code: "D", name: "D班" }), "D班")
  assert.equal(shiftTypeTitle({ code: "D", name: "日班" }), "D 日班")
})
