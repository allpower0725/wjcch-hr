import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { helpFeature } from "./features"
import { findGuide, helpGroups, helpPaths, shotFile, type HelpGuide } from "./help"
import { orderBySaved } from "./home-layout"

const guides = helpPaths().map((path) => [path.join("/"), findGuide(path)] as const)
const written = guides.flatMap(([path, page]) => page?.guide ? [[path, page.guide] as [string, HelpGuide]] : [])

test("the first guides are there, and every listed page opens", () => {
  assert.deepEqual(guides.map(([path]) => path), ["login", "profile", "roster", "roster/office", "roster/nursing", "roster/manager"])
  for (const [path, page] of guides) assert.ok(page, path)
  for (const [path, guide] of written) assert.ok(guide.steps.length > 2 && guide.questions.length, path)
})

test("排班 asks who you are first; the other guides open at once", () => {
  const roster = findGuide(["roster"])
  assert.equal(roster?.guide, undefined)
  assert.deepEqual(roster?.topic.roles?.map((role) => role.title), ["行政人員", "護理人員", "主管"])
  assert.equal(findGuide(["roster", "nursing"])?.role?.title, "護理人員")
  assert.equal(findGuide(["login"])?.guide?.title, "第一次登入與綁定 LINE")
})

test("topics still being written and addresses that do not exist have no page", () => {
  for (const path of [["leave"], ["roster", "leave"], ["login", "office"], ["roster", "office", "more"], ["constructor"], []]) assert.equal(findGuide(path), undefined, path.join("/"))
})

test("every picture exists, and each marker on it has its words", () => {
  for (const [path, guide] of written) for (const { shot } of guide.steps) {
    if (!shot) continue
    const file = shotFile(shot.name)
    assert.ok(file, `${path}: ${shot.name}`)
    assert.equal(file.marks.length, shot.marks.length, `${path}: ${shot.name}`)
    assert.ok(file.marks.flat().every((part) => part >= -1 && part <= 101), `${path}: ${shot.name}`)
    assert.ok(existsSync(join(import.meta.dirname, `../public/help/${shot.name}.webp`)), shot.name)
  }
})

test("no topic is listed twice", () => {
  const slugs = helpGroups.flatMap((group) => group.topics.map((topic) => topic.slug))
  assert.equal(new Set(slugs).size, slugs.length)
})

test("a saved home page order keeps its place; 使用說明 joins at the end", () => {
  assert.deepEqual(orderBySaved(["profile", "roster", helpFeature.slug], ["roster", "profile"]), ["roster", "profile", "help"])
})
