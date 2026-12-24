"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useEffect, useMemo, useRef, useState, type Ref } from "react"
import { Avatar, AvatarFallback } from "@ui-sdk/react/avatar"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel, type TreeItemData } from "@ui-sdk/react/tree"
import { Building2, ChevronDown, ChevronsDownUp, ChevronsUpDown, Download, Hospital, Phone, UsersRound, X } from "lucide-react"
import { ancestorValues, branchValues, buildOrgTree, orgStats, roleLabels, roleShortLabels, rootValues, searchOrgChart,
  unitPath, unitRoster, unitsWithin, type OrgChartData, type OrgNode, type OrgPerson, type OrgRole, type OrgTree } from "../lib/org-chart"
import { EmptySearchArt, OrgArt } from "./org-chart-art"
import { LoadingFeedback } from "./loading-state"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./org-chart.module.css"

gsap.registerPlugin(useGSAP)

type Opened = { unitId: number; personId?: number }

const toItems = (nodes: OrgNode[]): TreeItemData[] => nodes.map((node) => ({
  value: String(node.unit.id),
  label: node.unit.name,
  ...(node.children.length ? { children: toItems(node.children) } : {}),
}))

const kindOf = (node: OrgNode) => node.unit.depth === 0 ? "root" : node.unit.depth === 1 ? "department" : "unit"

/** 組織架構: the summary, a search across people and units, the whole unit tree, and each unit's people in a panel. */
export function OrgChart({ data }: { data: OrgChartData }) {
  const tree = useMemo(() => buildOrgTree(data), [data])
  const items = useMemo(() => toItems(tree.roots), [tree])
  const branches = useMemo(() => branchValues(tree), [tree])
  const roots = useMemo(() => rootValues(tree), [tree])
  const stats = orgStats(tree)

  const [expanded, setExpanded] = useState(branches)
  const [selected, setSelected] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [opened, setOpened] = useState<Opened>()
  const [open, setOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState("")
  const invoker = useRef<HTMLElement | null>(null)
  const root = useRef<HTMLDivElement>(null)

  const result = useMemo(() => searchOrgChart(tree, query), [tree, query])
  const searching = query.trim() !== ""
  const allOpen = branches.every((value) => expanded.includes(value))
  const allClosed = expanded.every((value) => roots.includes(value))

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
      gsap.from("[data-org-art]", {
        scale: 0.88, rotation: -4, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
        clearProps: "transform,opacity",
      })
      gsap.from("[data-org-art] [data-art-float]", {
        y: 6, opacity: 0, duration: 0.5, stagger: 0.07, delay: 0.15, ease: "power2.out", clearProps: "transform,opacity",
      })
      // The hospital first, then the lines down to the departments, then each department with its units.
      gsap.timeline({ defaults: { ease: "power2.out" } })
        .from("[data-org-root]", { y: -10, opacity: 0, duration: 0.36, clearProps: "transform,opacity" })
        .fromTo("[data-org-departments]", { "--draw": 0 }, { "--draw": 1, duration: 0.45 }, "-=0.12")
        .from("[data-org-department]", { y: 14, opacity: 0, duration: 0.42, stagger: 0.08, clearProps: "transform,opacity" }, "-=0.25")
    })
    return () => media.revert()
  }, { scope: root })

  function openUnit(unitId: number, personId?: number, from?: HTMLElement | null) {
    // The panel has no trigger part, so remember what opened it for focus on close.
    invoker.current = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const node = tree.byId.get(unitId)
    if (!node) return
    setSelected(String(unitId))
    setExpanded((current) => [...new Set([...current, ...ancestorValues(node)])])
    setOpened({ unitId, personId })
    setOpen(true)
  }

  async function download() {
    if (downloading) return
    setDownloading(true)
    setDownloadError("")
    try {
      const response = await fetch("/api/org-chart/export")
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error ?? "暫時無法匯出組織架構，請稍後再試。")
      }
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1]
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = encoded ? decodeURIComponent(encoded) : `org-chart-${data.today.replaceAll("-", "")}.xlsx`
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : "暫時無法匯出組織架構，請稍後再試。")
    } finally {
      setDownloading(false)
    }
  }

  const countText = !searching ? ""
    : result.total || result.units.length
      ? [result.total && `${result.total} 位同仁`, result.units.length && `${result.units.length} 個單位`].filter(Boolean).join("、")
      : "沒有符合的同仁或單位"

  return (
    <div ref={root} className={styles.layout}>
      <LoadingFeedback message={downloading ? "正在產生組織架構檔案…" : undefined} />
      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="org-summary">
        <div className={styles.heroText}>
          <h2 id="org-summary" className={styles.heroTitle}>{tree.roots[0]?.unit.name ?? "全院"}</h2>
          <dl className={styles.stats}>
            <div data-stat><dt>在職同仁</dt><dd><span className={styles.big}>{stats.people}</span> 人</dd></div>
          </dl>
          <p className={styles.breakdown} data-stat>
            一級部門 {stats.departments}・單位 {stats.units}・已登錄分機 {stats.withExt} 人
            {stats.onLeave > 0 && `・含留職停薪 ${stats.onLeave} 人`}
          </p>
          <p className={styles.date} data-stat>資料日期 {data.today}</p>
        </div>
        {data.canExport && (
          <Button className={`${buttons.basic} ${styles.exportButton}`} data-tone="primary" disabled={downloading}
            focusableWhenDisabled onClick={download}>
            <Download size={18} aria-hidden="true" /><span>匯出 Excel</span>
          </Button>
        )}
        <OrgArt className={styles.art} />
      </section>
      {downloadError && <Notice tone="error" role="alert" text={downloadError} />}

      <div className={styles.toolbar}>
        <search className={styles.search} aria-label="搜尋組織架構">
          <Field>
            <FieldLabel className="sr-only">搜尋同仁或單位</FieldLabel>
            <Input className={`${draft.note} ${styles.searchInput}`} type="search" value={query}
              placeholder="輸入姓名、職稱、單位或分機" autoComplete="off" autoCorrect="off" autoCapitalize="none"
              spellCheck={false} enterKeyHint="search" onValueChange={setQuery} />
          </Field>
        </search>
        <div className={styles.actions}>
          <Button className={buttons.basic} data-tone="neutral" disabled={allOpen} focusableWhenDisabled
            onClick={() => setExpanded(branches)}>
            <ChevronsUpDown size={18} aria-hidden="true" /><span className={styles.actionText}>全部展開</span>
          </Button>
          <Button className={buttons.basic} data-tone="neutral" disabled={allClosed} focusableWhenDisabled
            onClick={() => setExpanded(roots)}>
            <ChevronsDownUp size={18} aria-hidden="true" /><span className={styles.actionText}>全部收合</span>
          </Button>
        </div>
      </div>
      {/* With no match the empty state says so on screen; the status still tells screen readers. */}
      <p className={`${styles.resultCount} ${searching && !result.total && !result.units.length ? "sr-only" : ""}`} role="status">{countText}</p>

      {searching && (
        <SearchResults tree={tree} query={query} people={result.people} units={result.units} more={result.total - result.people.length}
          open={(unitId, personId, from) => openUnit(unitId, personId, from)} />
      )}

      <section className={`${panel.panel} ${styles.chartPanel}`} aria-label="組織樹">
        <Tree className={styles.tree} aria-label={`${tree.roots[0]?.unit.name ?? "全院"}組織架構`} items={items}
          value={selected} onValueChange={(value) => setSelected(typeof value === "string" ? value : null)}
          expanded={expanded} onExpandedChange={(next) => setExpanded([...new Set([...roots, ...next])])}
          expandOnPress={false} hiddenUntilFound onAction={(value) => openUnit(Number(value))}>
          {tree.roots.map((node) => <UnitItem key={node.unit.id} node={node} />)}
        </Tree>
        <ul className={styles.legend} aria-label="圖例">
          <li><span className={styles.legendIcon} data-kind="root" aria-hidden="true"><Hospital size={16} /></span>全院</li>
          <li><span className={styles.legendIcon} data-kind="department" aria-hidden="true"><Building2 size={16} /></span>一級部門</li>
          <li><span className={styles.legendIcon} data-kind="unit" aria-hidden="true"><UsersRound size={16} /></span>組、科與下層單位</li>
          <li><RoleBadge role="head" />主管</li>
          <li><RoleBadge role="acting" />代理主管</li>
        </ul>
      </section>

      <p className={styles.source}>
        點選單位可查看成員與分機。主管依目前有效的主管指派顯示，成員依同仁的所屬單位排列。分機可在「個人資料」申請修改。
      </p>

      <Dialog open={open} presentation="auto" onOpenChange={(next) => { if (!next) setOpen(false) }}>
        <DialogContent className={`${draft.dialog} ${styles.dialog}`}
          finalFocus={() => invoker.current?.isConnected ? invoker.current : null}>
          {opened && <MemberPanel key={`${opened.unitId}-${opened.personId ?? ""}`} tree={tree} {...opened} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function UnitItem({ node }: { node: OrgNode }) {
  const kind = kindOf(node)
  const branch = node.children.length > 0
  return (
    <TreeItem value={String(node.unit.id)} label={node.unit.name} className={styles.item} data-kind={kind}
      data-org-department={kind === "department" ? "" : undefined}>
      <TreeItemLabel className={styles.card} data-kind={kind} data-org-root={kind === "root" ? "" : undefined}>
        {kind === "root" ? <RootCard node={node} /> : <UnitCard node={node} branch={branch} kind={kind} />}
      </TreeItemLabel>
      {branch && (
        <TreeGroup className={styles.group} data-kind={kind} data-org-departments={kind === "root" ? "" : undefined}>
          {node.children.map((child) => <UnitItem key={child.unit.id} node={child} />)}
        </TreeGroup>
      )}
    </TreeItem>
  )
}

function RootCard({ node }: { node: OrgNode }) {
  // The hospital lists its own people in job title order, as the database sends them.
  const leaders = node.members.slice(0, 4)
    .map((person) => ({ person, role: node.managers.find((item) => item.person.id === person.id)?.role }))
  return <>
    <span className={styles.rootIcon} aria-hidden="true"><Hospital size={26} strokeWidth={1.8} /></span>
    <span className={styles.rootText}>
      <span className={styles.unitHead}>
        <span className={styles.rootName}>{node.unit.name}</span>
        <span className={styles.count}>全院 <b>{node.total}</b> 人</span>
      </span>
      {leaders.length > 0 && (
        <span className={styles.leaders}>
          {leaders.map(({ person, role }) => (
            <span key={person.id} className={styles.leader}>
              <span className={styles.leaderTitle}>{person.title ?? (role ? roleLabels[role] : "")}</span>
              <span className={styles.leaderName}>{person.name}</span>
              <Extension value={person.ext} compact />
            </span>
          ))}
        </span>
      )}
    </span>
  </>
}

function UnitCard({ node, branch, kind }: { node: OrgNode; branch: boolean; kind: "department" | "unit" }) {
  return <>
    {branch
      ? <TreeItemIndicator className={styles.indicator}><ChevronDown size={20} aria-hidden="true" /></TreeItemIndicator>
      : <span className={styles.indicatorSpace} aria-hidden="true" />}
    <span className={styles.unitIcon} data-kind={kind} aria-hidden="true">
      {kind === "department" ? <Building2 size={20} strokeWidth={1.9} /> : <UsersRound size={18} strokeWidth={1.9} />}
    </span>
    <span className={styles.unitText}>
      <span className={styles.unitHead}>
        <span className={styles.unitName}>{node.unit.name}</span>
        <span className={styles.count}>
          {branch ? <>共 <b>{node.total}</b> 人</> : <><b>{node.members.length}</b> 人</>}
        </span>
      </span>
      {node.managers.length > 0 && (
        <span className={styles.managers}>
          {node.managers.map(({ person, role }) => (
            <span key={`${person.id}-${role}`} className={styles.manager}>
              <RoleBadge role={role} short />
              <span>{person.name}</span>
              <Extension value={person.ext} compact />
            </span>
          ))}
        </span>
      )}
    </span>
  </>
}

function RoleBadge({ role, short = false }: { role: OrgRole; short?: boolean }) {
  return <span className={styles.badge} data-role={role}>{short ? roleShortLabels[role] : roleLabels[role]}</span>
}

function Extension({ value, compact = false }: { value: string | null; compact?: boolean }) {
  if (!value) return compact ? null : <span className={styles.ext} data-empty>未登錄分機</span>
  return (
    <span className={styles.ext} data-compact={compact || undefined}>
      <Phone size={15} aria-hidden="true" /><span>分機 <b>{value}</b></span>
    </span>
  )
}

function PersonAvatar({ person }: { person: OrgPerson }) {
  return (
    <Avatar className={styles.avatar} data-leave={person.onLeave || undefined}>
      <AvatarFallback className={styles.avatarFallback} aria-hidden="true">{Array.from(person.name)[0] ?? ""}</AvatarFallback>
    </Avatar>
  )
}

function SearchResults({ tree, query, people, units, more, open }: {
  tree: OrgTree
  query: string
  people: OrgPerson[]
  units: OrgNode[]
  more: number
  open: (unitId: number, personId: number | undefined, from: HTMLElement) => void
}) {
  if (!people.length && !units.length) {
    return (
      <section className={`${panel.panel} ${styles.empty}`} aria-label="搜尋結果">
        <EmptySearchArt className={styles.emptyArt} />
        <p>找不到符合「{query.trim()}」的同仁或單位，請換個關鍵字。</p>
      </section>
    )
  }
  return (
    <section className={`${panel.panel} ${styles.results}`} aria-label="搜尋結果">
      {units.length > 0 && (
        <ul className={styles.unitHits} aria-label="符合的單位">
          {units.map((node) => (
            <li key={node.unit.id}>
              <Button className={styles.unitHit} onClick={(event) => open(node.unit.id, undefined, event.currentTarget)}>
                <span className={styles.unitIcon} data-kind={kindOf(node)} aria-hidden="true">
                  {node.unit.depth === 1 ? <Building2 size={18} /> : <UsersRound size={16} />}
                </span>
                <span className={styles.hitText}>
                  <span className={styles.hitName}>{node.unit.name}</span>
                  <span className={styles.hitMeta}>{unitPath(node)}・{node.total} 人</span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {people.length > 0 && (
        <ul className={styles.personHits} aria-label="符合的同仁">
          {people.map((person) => {
            const node = tree.byId.get(person.unitId)
            return (
              <li key={person.id}>
                <Button className={styles.personHit} onClick={(event) => open(person.unitId, person.id, event.currentTarget)}>
                  <PersonAvatar person={person} />
                  <span className={styles.hitText}>
                    <span className={styles.hitName}>
                      {person.name}
                      {person.onLeave && <span className={styles.leave}>留停</span>}
                    </span>
                    <span className={styles.hitMeta}>{[person.title, person.duty].filter(Boolean).join("・")}</span>
                    {node && <span className={styles.hitMeta}>{unitPath(node)}</span>}
                  </span>
                  <Extension value={person.ext} />
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {more > 0 && <p className={styles.more}>另有 {more} 位符合的同仁，請輸入更完整的關鍵字。</p>}
    </section>
  )
}

function MemberPanel({ tree, unitId, personId }: Opened & { tree: OrgTree }) {
  const highlight = useRef<HTMLLIElement>(null)
  const node = tree.byId.get(unitId)

  useEffect(() => {
    highlight.current?.scrollIntoView({ block: "nearest" })
  }, [])

  if (!node) return null
  const groups = unitsWithin(node).map((unit) => ({ unit, rows: unitRoster(unit) })).filter((group) => group.rows.length)
  const heading = (unit: OrgNode) => unit === node ? node.unit.name : unit.path.slice(node.parent ? node.path.length : 0).join(" › ")

  return (
    <div className={`${draft.dialogStack} ${styles.dialogStack}`}>
      <DialogTitle className={draft.dialogTitle}>{node.unit.name}</DialogTitle>
      <DialogDescription className={draft.description}>
        {node.path.length > 1 && `${unitPath(node)}・`}{node.children.length ? `含下層單位共 ${node.total} 人` : `共 ${node.total} 人`}
      </DialogDescription>
      <div className={styles.memberBody}>
        {groups.length ? groups.map((group) => (
          <section key={group.unit.unit.id} className={styles.memberGroup} aria-labelledby={`org-group-${group.unit.unit.id}`}>
            {(groups.length > 1 || group.unit !== node) && (
              <h3 id={`org-group-${group.unit.unit.id}`} className={styles.groupTitle}>
                <span>{heading(group.unit)}</span><span className={styles.groupCount}>{group.unit.members.length} 人</span>
              </h3>
            )}
            <ul className={styles.people}>
              {group.rows.map(({ person, role, elsewhere }) => (
                <PersonRow key={`${person.id}-${role ?? ""}`} person={person} role={role}
                  elsewhere={elsewhere ? tree.byId.get(person.unitId)?.unit.name : undefined}
                  ref={person.id === personId ? highlight : undefined} />
              ))}
            </ul>
          </section>
        )) : (
          <div className={styles.emptyPanel}>
            <EmptySearchArt className={styles.emptyArt} />
            <p>這個單位目前沒有同仁。</p>
          </div>
        )}
      </div>
      <div className={`${shared.formActions} ${styles.dialogActions}`}>
        <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
          <X size={18} aria-hidden="true" /><span>關閉</span>
        </DialogClose>
      </div>
    </div>
  )
}

function PersonRow({ person, role, elsewhere, ref }: {
  person: OrgPerson
  role: OrgRole | null
  elsewhere?: string
  ref?: Ref<HTMLLIElement>
}) {
  const meta = [person.title, person.duty, elsewhere && `隸屬${elsewhere}`].filter(Boolean).join("・")
  return (
    <li ref={ref} className={styles.person} data-highlight={ref ? "" : undefined}>
      <PersonAvatar person={person} />
      <span className={styles.personText}>
        <span className={styles.personName}>
          {person.name}
          {role && <RoleBadge role={role} />}
          {person.onLeave && <span className={styles.leave}>留停</span>}
        </span>
        {meta && <span className={styles.personMeta}>{meta}</span>}
      </span>
      <Extension value={person.ext} />
    </li>
  )
}
