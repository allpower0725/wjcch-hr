import { ArrowRight, Award, GraduationCap, Minus, Pencil, Plus, type LucideProps } from "lucide-react"
import type { ComponentType } from "react"
import { employeeDate, licensePeriod, type EducationInput } from "../lib/employee-maintenance"
import {
  contactChanges, educationChangeParts, licenseChangeParts, rowChanges, type LicenseTypeOption, type LicenseValue,
  type ProfileSection, type RowChange, type SectionValue,
} from "../lib/profile-change"
import styles from "./profile-change.module.css"

const kindLabels = { added: "新增", removed: "移除", changed: "修改" } as const
const kindIcons: Record<keyof typeof kindLabels, ComponentType<LucideProps>> = { added: Plus, removed: Minus, changed: Pencil }
const partLabels: Record<string, string> = {
  school: "學校", major: "科系", highest: "最高學歷", licenseTypeId: "種類", certificateNo: "證號", validFrom: "起日",
  validTo: "迄日", noExpiry: "永久有效",
}

const empty = (value: string | null | undefined) => value || "未填"

/** A section with what it held and what is asked, the two kept together so the section decides their shape. */
export type DiffBody = { [S in ProfileSection]: { section: S; before: SectionValue[S]; after: SectionValue[S] } }[ProfileSection]

/** What a request asks: each contact field that changes, or each row added, removed or changed with the parts that differ. */
export function ProfileDiff({ body, licenseTypes = [] }: { body: DiffBody; licenseTypes?: LicenseTypeOption[] }) {
  if (body.section === "contact") {
    const changes = contactChanges(body.before, body.after)
    return (
      <dl className={styles.diff}>
        {changes.map((change) => (
          <div key={change.field} className={styles.diffRow} data-kind="changed">
            <dt>{change.label}</dt>
            <dd className={styles.diffValues}>
              <span className={styles.before}><span className="sr-only">原本</span>{empty(change.before)}</span>
              <ArrowRight className={styles.arrow} size={16} aria-hidden="true" />
              <span className={styles.after}><span className="sr-only">改為</span>{change.after ?? "清空"}</span>
            </dd>
          </div>
        ))}
      </dl>
    )
  }
  if (body.section === "education") {
    const changes = rowChanges(body.before, body.after, educationChangeParts)
    return <RowDiff changes={changes} unit="筆" icon={GraduationCap}
      title={(row) => [row.school, row.major].filter(Boolean).join("・") || "未填學校"}
      tag={(row) => row.highest ? "最高學歷" : undefined}
      part={(row, part) => part === "highest" ? (row.highest ? "是" : "否") : empty(row[part as "school" | "major"])} />
  }
  const name = (row: LicenseValue) => row.name ?? licenseTypes.find((type) => type.id === row.licenseTypeId)?.name ?? "未選種類"
  const changes = rowChanges(body.before, body.after, licenseChangeParts)
  return <RowDiff changes={changes} unit="張" icon={Award} title={name}
    detail={(row) => [row.certificateNo && `證號 ${row.certificateNo}`, licensePeriod(row) && `效期 ${licensePeriod(row)}`]
      .filter(Boolean).join("・")}
    part={(row, part) => {
      if (part === "licenseTypeId") return name(row)
      if (part === "noExpiry") return row.noExpiry ? "是" : "否"
      if (part === "certificateNo") return empty(row.certificateNo)
      return employeeDate(row[part as "validFrom" | "validTo"]) ?? "未填"
    }} />
}

function RowDiff<T extends EducationInput | LicenseValue>({ changes, unit, icon: Icon, title, tag, detail, part }: {
  changes: RowChange<T>[]
  unit: string
  icon: ComponentType<LucideProps>
  title(row: T): string
  tag?(row: T): string | undefined
  detail?(row: T): string
  part(row: T, part: string): string
}) {
  const shown = changes.filter((change) => change.kind !== "kept")
  const kept = changes.length - shown.length
  return (
    <div className={styles.diffList}>
      <ul className={styles.diff}>
        {shown.map((change, index) => {
          const row = (change.after ?? change.before) as T
          const kind = change.kind as keyof typeof kindLabels
          const KindIcon = kindIcons[kind]
          const meta = detail?.(row)
          return (
            <li key={row.id ?? `new-${index}`} className={styles.diffRow} data-kind={kind}>
              <Icon className={styles.diffIcon} size={20} aria-hidden="true" />
              <div className={styles.diffBody}>
                <p className={styles.diffTitle}>
                  <span className={styles.kind} data-kind={kind}><KindIcon size={14} aria-hidden="true" />{kindLabels[kind]}</span>
                  <span>{title(row)}</span>
                  {tag?.(row) && <span className={styles.rowTag}>{tag(row)}</span>}
                </p>
                {kind !== "changed" && meta && <p className={styles.diffMeta}>{meta}</p>}
                {kind === "changed" && <ul className={styles.parts}>
                  {change.parts.map((name) => (
                    <li key={name}>
                      <span className={styles.partLabel}>{partLabels[name]}</span>
                      <span className={styles.before}><span className="sr-only">原本</span>{part(change.before as T, name)}</span>
                      <ArrowRight className={styles.arrow} size={16} aria-hidden="true" />
                      <span className={styles.after}><span className="sr-only">改為</span>{part(row, name)}</span>
                    </li>
                  ))}
                </ul>}
              </div>
            </li>
          )
        })}
      </ul>
      {kept > 0 && <p className={styles.kept}>其餘 {kept} {unit}不變</p>}
    </div>
  )
}
