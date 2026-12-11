import assert from "node:assert/strict"
import test from "node:test"
import { ancestorValues, branchValues, buildOrgExport, buildOrgTree, orgStats, rootValues, searchOrgChart, unitPath, unitRoster,
  unitsWithin, type OrgChartData } from "./org-chart"

const data: OrgChartData = {
  today: "2026-12-11",
  canExport: true,
  units: [
    { id: 1, parentId: null, name: "醫院", depth: 0 },
    { id: 3, parentId: 1, name: "護理部", depth: 1 },
    { id: 18, parentId: 3, name: "內外科", depth: 2 },
    { id: 23, parentId: 18, name: "病房組", depth: 3 },
    { id: 20, parentId: 3, name: "門診組", depth: 2 },
    { id: 4, parentId: 1, name: "醫療部", depth: 1 },
  ],
  managers: [
    { unitId: 1, personId: 1, role: "head" },
    { unitId: 3, personId: 3, role: "head" },
    { unitId: 23, personId: 3, role: "head" },
    { unitId: 20, personId: 6, role: "acting" },
    { unitId: 20, personId: 99, role: "head" },
  ],
  people: [
    { id: 1, name: "院長甲", unitId: 1, title: "院長", duty: null, ext: "100", onLeave: false },
    { id: 2, name: "副院長乙", unitId: 1, title: "副院長", duty: null, ext: null, onLeave: false },
    { id: 3, name: "主任丙", unitId: 3, title: "主任", duty: "護理部主任", ext: "２０１", onLeave: false },
    { id: 4, name: "護理師丁", unitId: 23, title: "護理師", duty: "病房護理", ext: "305", onLeave: false },
    { id: 5, name: "護理師戊", unitId: 23, title: "護理師", duty: null, ext: null, onLeave: true },
    { id: 6, name: "職員己", unitId: 20, title: "職員", duty: "門診行政", ext: null, onLeave: false },
  ],
}

test("the tree nests units in order and counts people below each one", () => {
  const tree = buildOrgTree(data)
  assert.deepEqual(tree.roots.map((node) => node.unit.id), [1])
  const [hospital] = tree.roots
  assert.deepEqual(hospital.children.map((node) => node.unit.name), ["護理部", "醫療部"])
  assert.deepEqual(tree.byId.get(3)?.children.map((node) => node.unit.name), ["內外科", "門診組"])
  assert.deepEqual([hospital.total, tree.byId.get(3)?.total, tree.byId.get(18)?.total, tree.byId.get(4)?.total], [6, 4, 2, 0])
  assert.deepEqual(tree.byId.get(18)?.members, [])
  assert.equal(unitPath(tree.byId.get(23)!), "護理部 › 內外科 › 病房組")
  assert.equal(unitPath(hospital), "醫院")
  assert.deepEqual(unitsWithin(tree.byId.get(3)!).map((node) => node.unit.id), [3, 18, 23, 20])
  assert.deepEqual(ancestorValues(tree.byId.get(23)!), ["1", "3", "18"])
  assert.deepEqual(branchValues(tree), ["1", "3", "18"])
  assert.deepEqual(rootValues(tree), ["1"])
})

test("a unit lists its managers first, including one from another unit, and skips managers it cannot name", () => {
  const tree = buildOrgTree(data)
  assert.deepEqual(unitRoster(tree.byId.get(23)!).map((row) => [row.person.name, row.role, row.elsewhere]),
    [["主任丙", "head", true], ["護理師丁", null, false], ["護理師戊", null, false]])
  assert.deepEqual(unitRoster(tree.byId.get(20)!).map((row) => [row.person.name, row.role]), [["職員己", "acting"]])
  assert.deepEqual(unitRoster(tree.byId.get(1)!).map((row) => [row.person.name, row.role]), [["院長甲", "head"], ["副院長乙", null]])
})

test("the summary counts people, departments, units and extensions", () => {
  assert.deepEqual(orgStats(buildOrgTree(data)), { people: 6, onLeave: 1, departments: 2, units: 6, withExt: 3 })
})

test("search matches names, titles, duties, units and extensions, typed in either width", () => {
  const tree = buildOrgTree(data)
  const names = (query: string) => searchOrgChart(tree, query).people.map((person) => person.name)
  assert.deepEqual(names(""), [])
  assert.deepEqual(names("  "), [])
  assert.deepEqual(names("丁"), ["護理師丁"])
  assert.deepEqual(names("護理師"), ["護理師丁", "護理師戊"])
  assert.deepEqual(names("門診"), ["職員己"])
  assert.deepEqual(names("201"), ["主任丙"])
  assert.deepEqual(names("３０５"), ["護理師丁"])
  assert.deepEqual(names("內外科"), ["護理師丁", "護理師戊"])
  assert.deepEqual(searchOrgChart(tree, "組").units.map((node) => node.unit.name), ["病房組", "門診組"])
  // The hospital itself is not offered as a matching unit.
  assert.deepEqual(searchOrgChart(tree, "醫院").units, [])
  const limited = searchOrgChart(tree, "護理", 1)
  assert.deepEqual([limited.people.length, limited.total], [1, 4])
})

test("the export lists units in tree order and people with their extension and roles", () => {
  const sheet = buildOrgExport(data, new Date("2026-12-11T01:02:00Z"))
  assert.equal(sheet.title, "醫院組織架構")
  assert.equal(sheet.note, "資料日期：2026-12-11　下載時間：2026-12-11 09:02")
  assert.deepEqual([sheet.fileName, sheet.asciiName], ["組織架構_20261211.xlsx", "org-chart-20261211.xlsx"])
  assert.deepEqual(sheet.unitRows.map((row) => [row.level, row.name, row.parent, row.head, row.acting, row.direct, row.total]), [
    ["院級", "醫院", "", "院長甲（院長）", "", 2, 6],
    ["一級", "護理部", "醫院", "主任丙（主任）", "", 1, 4],
    ["二級", "內外科", "護理部", "", "", 0, 2],
    ["三級", "病房組", "內外科", "主任丙（主任）", "", 2, 2],
    ["二級", "門診組", "護理部", "", "職員己（職員）", 1, 1],
    ["一級", "醫療部", "醫院", "", "", 0, 0],
  ])
  assert.deepEqual(sheet.peopleRows.map((row) => [row.unit, row.name, row.ext, row.roles, row.status]), [
    ["醫院", "院長甲", "100", "醫院主管", "在職"],
    ["醫院", "副院長乙", "", "", "在職"],
    ["護理部", "主任丙", "２０１", "護理部主管、病房組主管", "在職"],
    ["護理部 › 內外科 › 病房組", "護理師丁", "305", "", "在職"],
    ["護理部 › 內外科 › 病房組", "護理師戊", "", "", "留職停薪"],
    ["護理部 › 門診組", "職員己", "", "門診組代理主管", "在職"],
  ])
})
