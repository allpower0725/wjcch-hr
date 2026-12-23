"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRef, type ComponentType, type ReactNode } from "react"
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar"
import { Button } from "@ui-sdk/react/button"
import { ArrowDown, Award, BriefcaseBusiness, CircleAlert, CircleCheck, CircleQuestionMark, Clock3, ContactRound, GraduationCap,
  Hospital, IdCard, Lock, Mail, MapPin, Phone, Smartphone, UserRound, type LucideProps } from "lucide-react"
import { avatarSource, employeeDate, employmentLabels, genderLabels, licensePeriod, licenseStatusLabels, managerRoleLabels,
  managerTerm, phoneText, type EmployeeLicense, type LicenseStatus } from "../lib/employee-maintenance"
import { addressText, highestEducation, licenseBreakdown, tenure, tenureParts, type MyProfileView } from "../lib/profile"
import type { PageAttention } from "../lib/attention-items-db"
import { profileSectionLabels, type ProfileSection } from "../lib/profile-change"
import { ProgressUpdates } from "./approval-progress"
import { AttentionItem, AttentionList } from "./attention-items"
import { EducationEmptyArt, LicenseEmptyArt, ProfileArt } from "./profile-art"
import { ProfileChangeButton, ProfileRequestStrip, profileHeadings } from "./profile-change"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./my-profile.module.css"

gsap.registerPlugin(useGSAP)

type Icon = ComponentType<LucideProps>

const sectionIcons = { contact: ContactRound, education: GraduationCap, licenses: Award }
const statusIcons: Record<LicenseStatus, Icon> = {
  valid: CircleCheck, expired: CircleAlert, not_yet_valid: Clock3, validity_unknown: CircleQuestionMark,
}

/**
 * 個人資料: the signed-in person's own record. A summary card leads with tenure, licenses and the highest education;
 * contact details, education and licenses follow, each with 修改 and where its latest request stands, then the data only
 * HR records. 待處理事項 names the sections whose request was returned and leads to them.
 */
export function MyProfilePage({ view, attention }: { view: MyProfileView; attention: PageAttention<"profile"> }) {
  const root = useRef<HTMLDivElement>(null)
  const { today, profile } = view
  const served = tenure(profile.hireDate, today)
  const highest = highestEducation(profile.education)
  const licenses = licenseBreakdown(profile.licenses)
  const breakdown = [profile.hireDate && `到職 ${employeeDate(profile.hireDate)}`, licenses && `證照 ${licenses}`]
    .filter((part): part is string => Boolean(part))

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const settle = { ease: "power2.out", clearProps: "transform,opacity" }
      gsap.from("[data-profile-avatar]", { ...settle, scale: 0.82, opacity: 0, duration: 0.45, ease: "back.out(1.7)" })
      gsap.from("[data-stat]", { ...settle, y: 8, opacity: 0, duration: 0.34, stagger: 0.07, delay: 0.1 })
      gsap.from("[data-profile-art]", {
        ...settle, scale: 0.88, rotation: -5, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
      })
      gsap.from("[data-profile-art] [data-art-float]", { ...settle, y: 6, opacity: 0, duration: 0.5, stagger: 0.06, delay: 0.15 })
      gsap.from("[data-profile-card]", { ...settle, y: 12, opacity: 0, duration: 0.4, stagger: 0.06, delay: 0.12 })
    })
    return () => media.revert()
  }, { scope: root })

  return (
    <div ref={root} className={styles.layout}>
      <ProgressUpdates card="profile" fresh={attention.updates} readAt={attention.readAt} action={(update, title) =>
        update.of === "profile_change" && (
          <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${title}`}
            render={<a href={`#${profileHeadings[update.details.section]}`} />}>
            <ArrowDown size={18} aria-hidden="true" /><span>查看</span>
          </Button>
        )} />
      <AttentionList>
        {attention.waiting.map((item) => {
          const label = profileSectionLabels[item.section]
          return (
            <AttentionItem key={item.section} icon={sectionIcons[item.section]} title={`${label}修改申請`}
              badges={[{ label: "已退回", tone: "issue" }]} reason={item.reason}
              action={
                <Button className={buttons.basic} data-tone="primary" aria-label={`前往${label}`}
                  render={<a href={`#${profileHeadings[item.section]}`} />}>
                  <ArrowDown size={18} aria-hidden="true" /><span>前往</span>
                </Button>
              } />
          )
        })}
      </AttentionList>
      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="profile-name">
        <ProfileAvatar url={profile.avatarUrl} />
        <div className={styles.identity}>
          <h2 id="profile-name" className={styles.name}>{profile.name}</h2>
          <p className={styles.role}>{[profile.unitPath, profile.jobTitle].filter(Boolean).join("・")}</p>
        </div>
        <dl className={styles.stats}>
          <div data-stat>
            <dt>年資</dt>
            <dd>{served ? <TenureValue parts={tenureParts(served)} /> : <span className={styles.muted}>未登錄</span>}</dd>
          </div>
          <div data-stat>
            <dt>證照</dt>
            <dd><span className={styles.big}>{profile.licenses.length}</span> 張</dd>
          </div>
          <div data-stat>
            <dt>最高學歷</dt>
            <dd className={styles.school}>{highest ? highest.school : <span className={styles.muted}>未登錄</span>}</dd>
          </div>
        </dl>
        {breakdown.length > 0 && (
          <p className={styles.breakdown} data-stat>{breakdown.map((part) => <span key={part}>{part}</span>)}</p>
        )}
        <ProfileArt className={styles.art} />
      </section>

      <div className={styles.sections}>
        <Section id={profileHeadings.contact} title="聯絡方式" icon={ContactRound} wide change={{ section: "contact", view }}>
          <dl className={styles.tiles}>
            <Tile icon={Smartphone} label="手機">{profile.mobilePhone}</Tile>
            <Tile icon={Phone} label="電話">{phoneText(profile)}</Tile>
            <Tile icon={Hospital} label="院內分機">{profile.phoneExt}</Tile>
            <Tile icon={Mail} label="電子郵件">{profile.email}</Tile>
            <Tile icon={MapPin} label="地址" wide>{addressText(profile)}</Tile>
          </dl>
        </Section>

        <Section id={profileHeadings.education} title="學歷" icon={GraduationCap} count={profile.education.length} unit="筆"
          change={{ section: "education", view }}>
          {profile.education.length ? (
            <ul className={styles.items}>
              {profile.education.map((item) => (
                <li key={item.id} className={styles.item}>
                  <GraduationCap className={styles.itemIcon} size={20} aria-hidden="true" />
                  <div className={styles.itemBody}>
                    <p className={styles.itemTitle}>
                      <span>{item.school}</span>
                      {item.highest && <span className={styles.tag}>最高學歷</span>}
                    </p>
                    {item.major && <p className={styles.itemMeta}>{item.major}</p>}
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty art={<EducationEmptyArt className={styles.emptyArt} />}>尚未登錄學歷</Empty>}
        </Section>

        <Section id={profileHeadings.licenses} title="證照" icon={Award} count={profile.licenses.length} unit="張"
          change={{ section: "licenses", view }}>
          {profile.licenses.length ? (
            <ul className={styles.items}>
              {profile.licenses.map((license) => <LicenseItem key={license.id} license={license} />)}
            </ul>
          ) : <Empty art={<LicenseEmptyArt className={styles.emptyArt} />}>尚未登錄證照</Empty>}
        </Section>

        <Section id="profile-basic" title="基本資料" icon={IdCard} locked>
          <dl className={styles.facts}>
            <Fact label="員工編號"><span className={styles.number}>{profile.employeeNo}</span></Fact>
            <Fact label="姓名">{profile.name}</Fact>
            <Fact label="性別">{profile.gender ? genderLabels[profile.gender] ?? profile.gender : undefined}</Fact>
            <Fact label="出生日期">{employeeDate(profile.birthDate)}</Fact>
            <Fact label="身分證號">{profile.nationalId && <span className={styles.number}>{profile.nationalId}</span>}</Fact>
          </dl>
        </Section>

        <Section id="profile-job" title="任職" icon={BriefcaseBusiness} locked>
          <dl className={styles.facts}>
            <Fact label="單位">{profile.unitPath}</Fact>
            <Fact label="職稱">{profile.jobTitle}</Fact>
            <Fact label="職務">{profile.jobDuty}</Fact>
            <Fact label="聘用類別">{profile.employmentType}</Fact>
            <Fact label="人事狀態">{employmentLabels[profile.employment]}</Fact>
            <Fact label="到職日">{employeeDate(profile.hireDate)}</Fact>
            {profile.managerRoles.length > 0 && (
              <Fact label="主管職">
                <ul className={styles.lines}>
                  {profile.managerRoles.map((role, index) => {
                    const term = managerTerm(role)
                    return <li key={index}>{role.unitPath} {managerRoleLabels[role.role]}{term && `（${term}）`}</li>
                  })}
                </ul>
              </Fact>
            )}
          </dl>
        </Section>
      </div>

      <p className={styles.note}><Lock size={18} aria-hidden="true" />基本資料與任職資料如需更正，請洽人事。</p>
    </div>
  )
}

// The name sits beside the picture, so the picture itself is decoration.
function ProfileAvatar({ url }: { url: string | null }) {
  const source = avatarSource(url)
  return (
    <Avatar className={styles.avatar} data-profile-avatar>
      {source && <AvatarImage className={styles.avatarImage} src={source} alt="" referrerPolicy="no-referrer" />}
      <AvatarFallback className={styles.avatarFallback} aria-hidden="true">
        <UserRound size={36} aria-hidden="true" />
      </AvatarFallback>
    </Avatar>
  )
}

function TenureValue({ parts }: { parts: [number, string][] }) {
  if (!parts.length) return <>未滿 1 個月</>
  return parts.map(([value, unit]) => <span key={unit}><span className={styles.big}>{value}</span> {unit} </span>)
}

// A section one may change has 修改 beside its title and its latest request above its content. Its heading takes focus
// when the button that sent or withdrew a request goes away.
function Section({ id, title, icon: Icon, count, unit, wide = false, locked = false, change, children }: {
  id: string
  title: string
  icon: Icon
  count?: number
  unit?: string
  wide?: boolean
  locked?: boolean
  change?: { section: ProfileSection; view: MyProfileView }
  children: ReactNode
}) {
  return (
    <section className={`${panel.panel} ${styles.card}`} data-wide={wide || undefined} aria-labelledby={id} data-profile-card>
      <div className={styles.cardHead}>
        <h2 id={id} className={styles.cardTitle} tabIndex={change ? -1 : undefined}>
          <span className={styles.cardIcon}><Icon size={20} aria-hidden="true" /></span>
          <span>{title}</span>
          {count !== undefined && <span className={panel.count}>{count}<span className="sr-only">{unit}</span></span>}
          {locked && <Lock className={styles.lock} size={16} aria-hidden="true" />}
        </h2>
        {change && <ProfileChangeButton {...change} />}
      </div>
      {change && <ProfileRequestStrip {...change} />}
      {children}
    </section>
  )
}

function Tile({ icon: Icon, label, wide = false, children }: { icon: Icon; label: string; wide?: boolean; children?: ReactNode }) {
  return (
    <div className={styles.tile} data-wide={wide || undefined}>
      <dt><span className={styles.tileIcon}><Icon size={18} aria-hidden="true" /></span>{label}</dt>
      <dd>{children || <span className={styles.muted}>未填</span>}</dd>
    </div>
  )
}

function Fact({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children || <span className={styles.muted}>未登錄</span>}</dd>
    </div>
  )
}

function LicenseItem({ license }: { license: EmployeeLicense }) {
  const StatusIcon = statusIcons[license.status]
  const period = licensePeriod(license)
  const meta = [license.certificateNo && `證號 ${license.certificateNo}`, period && `效期 ${period}`].filter(Boolean)
  return (
    <li className={styles.item}>
      <Award className={styles.itemIcon} size={20} aria-hidden="true" />
      <div className={styles.itemBody}>
        <p className={styles.itemTitle}>
          <span>{license.name}</span>
          <span className={styles.status} data-status={license.status}>
            <StatusIcon size={16} aria-hidden="true" />{licenseStatusLabels[license.status]}
          </span>
        </p>
        {meta.length > 0 && <p className={styles.itemMeta}>{meta.join("・")}</p>}
      </div>
    </li>
  )
}

function Empty({ art, children }: { art: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.empty}>
      {art}
      <p>{children}</p>
    </div>
  )
}
