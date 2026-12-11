// 組織架構: the hospital's unit tree, its current managers and the people in service, as hr.org_chart returns them.

export type OrgRole = "head" | "deputy" | "acting"
export type OrgUnit = { id: number; parentId: number | null; name: string; depth: number }
export type OrgManager = { unitId: number; personId: number; role: OrgRole }
export type OrgPerson = {
  id: number
  name: string
  unitId: number
  title: string | null
  duty: string | null
  ext: string | null
  onLeave: boolean
}
export type OrgChartData = { today: string; canExport: boolean; units: OrgUnit[]; managers: OrgManager[]; people: OrgPerson[] }
export type OrgChartResult = OrgChartData | { status: number; error: string }

export const roleLabels: Record<OrgRole, string> = { head: "主管", deputy: "副主管", acting: "代理主管" }
export const roleShortLabels: Record<OrgRole, string> = { head: "主管", deputy: "副主管", acting: "代理" }

export type OrgAssignment = { person: OrgPerson; role: OrgRole }
export type OrgNode = {
  unit: OrgUnit
  parent: OrgNode | null
  children: OrgNode[]
  /** People whose own unit this is, in the database's order: managers of the unit first. */
  members: OrgPerson[]
  /** The unit's current managers, who may belong to another unit. */
  managers: OrgAssignment[]
  /** Names from the first level down to this unit; the hospital itself stays out unless it is the unit. */
  path: string[]
  total: number
}
export type OrgTree = { roots: OrgNode[]; byId: Map<number, OrgNode>; order: OrgNode[]; people: Map<number, OrgPerson> }

/** Builds the tree in the order the database sent the units (parents first, siblings by sort order). */
export function buildOrgTree(data: Pick<OrgChartData, "units" | "managers" | "people">): OrgTree {
  const byId = new Map<number, OrgNode>()
  const roots: OrgNode[] = []
  const order: OrgNode[] = []
  for (const unit of data.units) {
    const parent = unit.parentId === null ? null : byId.get(unit.parentId) ?? null
    const node: OrgNode = {
      unit, parent, children: [], members: [], managers: [], total: 0,
      path: parent ? [...(parent.parent ? parent.path : []), unit.name] : [unit.name],
    }
    byId.set(unit.id, node)
    order.push(node)
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  const people = new Map(data.people.map((person) => [person.id, person]))
  for (const person of data.people) byId.get(person.unitId)?.members.push(person)
  for (const { unitId, personId, role } of data.managers) {
    const node = byId.get(unitId)
    const person = people.get(personId)
    if (node && person) node.managers.push({ person, role })
  }
  // Children always come after their parent, so counting backwards adds each unit to its parent once it is complete.
  for (const node of [...order].reverse()) {
    node.total += node.members.length
    if (node.parent) node.parent.total += node.total
  }
  return { roots, byId, order, people }
}

export const unitPath = (node: OrgNode) => node.path.join(" › ")

/** Every unit inside a node, the node first, in tree order. */
export function unitsWithin(node: OrgNode): OrgNode[] {
  return [node, ...node.children.flatMap(unitsWithin)]
}

/** The units a person manages, in tree order. */
export function assignmentsOf(tree: OrgTree, personId: number) {
  return tree.order.flatMap((node) => node.managers.filter((item) => item.person.id === personId)
    .map((item) => ({ node, role: item.role })))
}

/**
 * One unit's people for the member panel: the unit's managers first (with those from other units marked), then the
 * rest of its own members. Managers keep the order head, deputy, acting.
 */
export function unitRoster(node: OrgNode) {
  const managerIds = new Set(node.managers.map((item) => item.person.id))
  return [
    ...node.managers.map(({ person, role }) => ({ person, role, elsewhere: person.unitId !== node.unit.id })),
    ...node.members.filter((person) => !managerIds.has(person.id)).map((person) => ({ person, role: null, elsewhere: false })),
  ]
}

export function orgStats(tree: OrgTree) {
  const people = [...tree.people.values()].filter((person) => tree.byId.has(person.unitId))
  return {
    people: people.length,
    onLeave: people.filter((person) => person.onLeave).length,
    departments: tree.roots.reduce((count, root) => count + root.children.length, 0),
    units: tree.order.length,
    withExt: people.filter((person) => person.ext).length,
  }
}

// Full-width letters and digits typed on a phone match their half-width forms; case and spaces are ignored.
export const searchText = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "")

export type OrgSearchResult = { people: OrgPerson[]; units: OrgNode[]; total: number }

/** People by name, title, duty, unit or extension, and units by name, in tree order. Shows at most `limit` people. */
export function searchOrgChart(tree: OrgTree, query: string, limit = 60): OrgSearchResult {
  const needle = searchText(query)
  if (!needle) return { people: [], units: [], total: 0 }
  const units = tree.order.filter((node) => node.parent && searchText(node.unit.name).includes(needle))
  const matched = tree.order.flatMap((node) => node.members.filter((person) =>
    [person.name, person.title, person.duty, person.ext, ...node.path].some((field) => field && searchText(field).includes(needle))))
  return { people: matched.slice(0, limit), units, total: matched.length }
}

/** Every branch's value, for 全部展開. */
export const branchValues = (tree: OrgTree) => tree.order.filter((node) => node.children.length).map((node) => String(node.unit.id))

/** The hospital and its first-level departments stay open after 全部收合, so the departments still show. */
export const rootValues = (tree: OrgTree) => tree.roots.map((node) => String(node.unit.id))

/** A unit's ancestors, nearest last, for revealing it in the tree. */
export function ancestorValues(node: OrgNode) {
  const values: string[] = []
  for (let up = node.parent; up; up = up.parent) values.unshift(String(up.unit.id))
  return values
}

const levelNames = ["院級", "一級", "二級", "三級", "四級", "五級", "六級", "七級", "八級", "九級"]
export const levelName = (depth: number) => levelNames[depth] ?? `${depth} 級`

const personLabel = (person: OrgPerson) => person.title ? `${person.name}（${person.title}）` : person.name
const fileSafe = (text: string) => text.replace(/[\\/:*?"<>|]/g, "-")

const taipeiTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
})

export type OrgExport = {
  title: string
  note: string
  fileName: string
  asciiName: string
  unitRows: { level: string; depth: number; name: string; parent: string; head: string; deputy: string; acting: string; direct: number; total: number }[]
  peopleRows: { unit: string; name: string; title: string; duty: string; ext: string; roles: string; status: string }[]
}

/** The two sheets of the Excel file: units in tree order, then people by unit with their extension and manager roles. */
export function buildOrgExport(data: OrgChartData, generatedAt: Date): OrgExport {
  const tree = buildOrgTree(data)
  const hospital = tree.roots[0]?.unit.name ?? "全院"
  const names = (node: OrgNode, role: OrgRole) => node.managers.filter((item) => item.role === role)
    .map((item) => personLabel(item.person)).join("、")
  const stamp = data.today.replaceAll("-", "")
  return {
    title: `${hospital}組織架構`,
    note: `資料日期：${data.today}　下載時間：${taipeiTime.format(generatedAt)}`,
    fileName: `${fileSafe(`組織架構_${stamp}`)}.xlsx`,
    asciiName: `org-chart-${stamp}.xlsx`,
    unitRows: tree.order.map((node) => ({
      level: levelName(node.unit.depth),
      depth: node.unit.depth,
      name: node.unit.name,
      parent: node.parent?.unit.name ?? "",
      head: names(node, "head"),
      deputy: names(node, "deputy"),
      acting: names(node, "acting"),
      direct: node.members.length,
      total: node.total,
    })),
    peopleRows: tree.order.flatMap((node) => node.members.map((person) => ({
      unit: node.parent ? unitPath(node) : node.unit.name,
      name: person.name,
      title: person.title ?? "",
      duty: person.duty ?? "",
      ext: person.ext ?? "",
      roles: assignmentsOf(tree, person.id).map((item) => `${item.node.unit.name}${roleLabels[item.role]}`).join("、"),
      status: person.onLeave ? "留職停薪" : "在職",
    }))),
  }
}
