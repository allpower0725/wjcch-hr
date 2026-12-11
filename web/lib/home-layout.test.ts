import assert from "node:assert/strict"
import test from "node:test"
import { isHomeSlugList, orderBySaved, orderToSave, parseHomeLayout, parseHomeLayoutPost } from "./home-layout"

test("a saved order ranks only the cards shown, and new cards go last in their default order", () => {
  const shown = ["profile", "attendance", "corrections", "roster", "calendar"]
  assert.deepEqual(orderBySaved(shown, undefined), shown)
  assert.deepEqual(orderBySaved(shown, ["calendar", "requests", "profile"]),
    ["calendar", "profile", "attendance", "corrections", "roster"])
  assert.deepEqual(orderBySaved(["approvals", "employees"], ["admin/identity", "employees"]), ["employees", "approvals"])
})

test("saving keeps the place of saved cards that are hidden right now", () => {
  assert.deepEqual(orderToSave(["employees", "approvals"], ["admin/identity", "approvals", "employees"]),
    ["employees", "approvals", "admin/identity"])
  assert.deepEqual(orderToSave(["a"], Array.from({ length: 40 }, (_, n) => `f${n}`)).length, 30)
})

test("only well-formed codes are accepted", () => {
  assert.ok(isHomeSlugList(["profile", "admin/data-initialization", "a".repeat(64)]))
  for (const value of [[], ["profile", "profile"], ["Profile"], ["/profile"], ["admin//x"], ["profile-"], ["a".repeat(65)],
    [1], "profile", Array.from({ length: 31 }, (_, n) => `f${n}`)]) {
    assert.equal(isHomeSlugList(value), false, JSON.stringify(value))
  }
})

test("a save request names one section and its codes, nothing else", () => {
  assert.deepEqual(parseHomeLayoutPost({ section: "management", slugs: ["approvals"] }),
    { section: "management", slugs: ["approvals"] })
  assert.equal(parseHomeLayoutPost({ section: "admin", slugs: ["approvals"] }), undefined)
  assert.equal(parseHomeLayoutPost({ section: "personal", slugs: ["profile"], employeeId: 1 }), undefined)
  assert.equal(parseHomeLayoutPost(null), undefined)
  assert.equal(parseHomeLayoutPost([]), undefined)
})

test("a malformed saved layout counts as none", () => {
  assert.deepEqual(parseHomeLayout({ personal: ["calendar"], management: ["Bad"], other: ["x"] }), { personal: ["calendar"] })
  assert.deepEqual(parseHomeLayout(null), {})
  assert.deepEqual(parseHomeLayout(["personal"]), {})
})
