import assert from "node:assert/strict"
import { test } from "node:test"
import {
  initializationSummary, initializationTables, initializationTotal, isInitializationCounts, type InitializationCounts,
} from "./data-initialization"

const none = () => Object.fromEntries(initializationTables.map((table) => [table, 0])) as InitializationCounts

test("each table is counted once", () => {
  assert.equal(initializationTables.length, 31)
  assert.equal(new Set(initializationTables).size, 31)
})

test("counts name every table and nothing else", () => {
  assert.ok(isInitializationCounts(none()))
  const { shift_swap: _, ...missing } = none()
  for (const value of [null, [], {}, missing, { ...none(), employee: 1 }, { ...none(), shift_swap: -1 },
    { ...none(), shift_swap: 1.5 }, { ...none(), shift_swap: "1" }]) {
    assert.equal(isInitializationCounts(value), false, JSON.stringify(value))
  }
})

test("the page adds up each line and names only the parts that hold records", () => {
  const counts = { ...none(), roster_version: 2, leave_request: 3, shift_swap: 1, annual_leave_opening: 2, comp_leave_opening: 1 }
  const lines = initializationSummary(counts)
  assert.deepEqual(lines.map((line) => line.total), [2, 4, 0, 3, 0, 0])
  assert.deepEqual(lines[1].parts, [{ name: "請假", count: 3 }, { name: "調班", count: 1 }])
  assert.deepEqual(lines[2].parts, [])
  assert.equal(initializationTotal(counts), 9)
})
