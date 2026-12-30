import type { ReactNode } from "react"
import { featureIcons } from "./feature-icons"
import type { Feature } from "../lib/features"
import styles from "./feature-art.module.css"

// The palette of the feature pictures: the site's blues, the mark's green, and butter, coral and skin tones.
const white = "#fff"
const deep = "#2b598b"
const blue = "#386da7"
const mist = "#a9bede"
const mint = "#a6d6cb"
const green = "#2b7565"
const butter = "#f5c451"
const coral = "#e58a6a"
const ink = "#2c3d50"
const skin = "#f2c9ab"
const wood = "#f2d9c4"
const moon = "#fdf3cf"
const empty = "#eef3f7"

type Tone = "sky" | "mint" | "butter" | "blush"

const tones: Record<string, Tone> = {
  profile: "blush", attendance: "sky", corrections: "sky", leave: "mint", overtime: "sky", roster: "mint",
  calendar: "butter", "org-chart": "butter", help: "sky",
  approvals: "mint", "unit-attendance": "sky", "monthly-report": "mint", employees: "blush", "admin/identity": "blush",
  "admin/data-initialization": "sky", "admin/shift-types": "mint", "admin/line-bindings": "butter",
  "admin/feature-access": "butter", "admin/punch-roster": "sky", "admin/email-log": "butter",
}

const times = (count: number, draw: (index: number) => ReactNode) => Array.from({ length: count }, (_, index) => draw(index))

/** Each picture is drawn on a 160 × 120 board; its view box crops it to a square. */
export const pictures: Record<string, { viewBox: string; draw: (day: number) => ReactNode }> = {
  profile: { viewBox: "22 2 120 120", draw: () => <>
    <path d="M66-4l16 26 16-26" stroke={coral} strokeWidth="7" fill="none" />
    <rect x="42" y="22" width="80" height="104" rx="10" fill={white} />
    <rect x="72" y="17" width="20" height="10" rx="4" fill={ink} />
    <circle cx="82" cy="54" r="17" fill="#f6cdbb" />
    <circle cx="82" cy="50" r="7.5" fill={skin} />
    <path d="M74 49c0-11 16-11 16 0-4-4-11-4-16 0z" fill={ink} />
    <path d="M69 65c2-9 24-9 26 0a17 17 0 0 1-26 0z" fill={blue} />
    <path d="M58 84h48M62 96h40" stroke="#e4b6a2" strokeWidth="6" strokeLinecap="round" />
    <path d="M62 108h24" stroke={mist} strokeWidth="6" strokeLinecap="round" />
  </> },
  attendance: { viewBox: "30 8 118 118", draw: () => <>
    <rect x="34" y="16" width="66" height="104" rx="12" fill={deep} />
    <rect x="42" y="25" width="50" height="40" rx="6" fill="#eaf3ff" />
    <circle cx="67" cy="45" r="15" fill={white} stroke={blue} strokeWidth="3" />
    <path d="M67 36v9l7 4" stroke={coral} strokeWidth="3" fill="none" strokeLinecap="round" />
    {times(9, (i) => <rect key={i} x={46 + (i % 3) * 16} y={73 + Math.floor(i / 3) * 12} width="10" height="7" rx="2" fill={mist} />)}
    <path d="M96 60h34a5 5 0 0 1 5 5v32a5 5 0 0 1-5 5H96z" fill={white} />
    <path d="M106 72h20M106 82h20" stroke={mist} strokeWidth="4" strokeLinecap="round" />
    <circle cx="132" cy="98" r="13" fill={mint} />
    <path d="M126 98l4 4 8-8" stroke={green} strokeWidth="3.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </> },
  corrections: { viewBox: "36 12 124 124", draw: () => <>
    <rect x="38" y="20" width="74" height="104" rx="9" fill={white} />
    <path d="M38 39V29a9 9 0 0 1 9-9h56a9 9 0 0 1 9 9v10z" fill={blue} />
    {[[48, 50], [80, 50], [48, 68], [48, 86], [80, 86]].map(([x, y]) =>
      <rect key={`${x}-${y}`} x={x} y={y} width="22" height="9" rx="3" fill={mist} />)}
    <rect x="78" y="65" width="26" height="15" rx="4" fill="#fdf1ea" stroke={coral} strokeWidth="2.5" strokeDasharray="4 3" />
    <g transform="translate(104 73) rotate(38)">
      <path d="M0 0l9-6h42v12H9z" fill={butter} />
      <path d="M0 0l9-6v12z" fill={wood} />
      <path d="M0 0l4-2.6v5.2z" fill={ink} />
      <rect x="45" y="-6" width="10" height="12" rx="3" fill={coral} />
    </g>
  </> },
  leave: { viewBox: "24 8 120 120", draw: () => <>
    <g transform="rotate(-7 57 60)">
      <rect x="28" y="24" width="58" height="72" rx="9" fill={white} />
      <circle cx="57" cy="52" r="11" fill={butter} />
      {times(8, (i) => <path key={i} d="M57 36v-4" transform={`rotate(${i * 45} 57 52)`} stroke={butter} strokeWidth="3.5" strokeLinecap="round" />)}
      <path d="M42 82h30" stroke={mint} strokeWidth="6" strokeLinecap="round" />
    </g>
    <g transform="rotate(7 111 74)">
      <rect x="82" y="38" width="58" height="72" rx="9" fill={deep} />
      <path d="M117 55a14 14 0 1 0 6 21 12 12 0 0 1-6-21z" fill={moon} />
      <circle cx="124" cy="60" r="1.8" fill={white} />
      <path d="M96 97h30" stroke={mist} strokeWidth="6" strokeLinecap="round" />
    </g>
    <path d="M92 22c14-6 26-2 32 8m2-11l-1 12-11-2M74 112c-14 5-25 1-31-9m-2 11l1-12 11 2" stroke={green} strokeWidth="4"
      fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </> },
  overtime: { viewBox: "12 -8 142 142", draw: () => <>
    <rect x="24" y="12" width="60" height="64" rx="7" fill={deep} />
    <path d="M75 22a10 10 0 1 0 3 15 9 9 0 0 1-3-15z" fill={moon} />
    <circle cx="36" cy="26" r="1.8" fill={white} />
    <circle cx="42" cy="58" r="1.8" fill={white} />
    <path d="M54 12v64M24 44h60" stroke={white} strokeWidth="4" />
    <path d="M90 58l36-8 6 58H72z" fill={butter} opacity=".45" />
    <path d="M134 106V66L112 36" stroke={ink} strokeWidth="5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="134" cy="66" r="4.5" fill={ink} />
    <path d="M104 30l14 10 8 14-38 8c-2-14 4-26 16-32z" fill={coral} />
    <rect x="120" y="102" width="28" height="7" rx="3.5" fill={ink} />
    <rect x="82" y="102" width="30" height="6" rx="2" fill={white} />
    <rect x="12" y="108" width="142" height="10" rx="4" fill="#c79a78" />
    <circle cx="50" cy="91" r="16" fill={white} stroke={blue} strokeWidth="4" />
    <path d="M50 81v10l7 4M50 71v-4" stroke={ink} strokeWidth="3" fill="none" strokeLinecap="round" />
  </> },
  roster: { viewBox: "18 6 128 128", draw: () => <>
    <rect x="26" y="24" width="106" height="100" rx="11" fill={white} />
    <path d="M26 35a11 11 0 0 1 11-11h84a11 11 0 0 1 11 11v10H26z" fill={green} />
    <path d="M50 16v14M108 16v14" stroke={ink} strokeWidth="5" strokeLinecap="round" />
    {[mist, butter, mint, mist, empty, mint, mist, empty, butter, mist, butter, mint, mist, mint, empty].map((fill, i) =>
      <rect key={i} x={35 + (i % 5) * 18.5} y={53 + Math.floor(i / 5) * 21} width="14" height="16" rx="4" fill={fill} />)}
    <g transform="translate(110 104) rotate(-52)">
      <path d="M0 0l9-6h38v12H9z" fill={coral} />
      <path d="M0 0l9-6v12z" fill={wood} />
      <path d="M0 0l4-2.6v5.2z" fill={ink} />
    </g>
  </> },
  calendar: { viewBox: "30 14 122 122", draw: (day) => <>
    <path d="M10 14c30 16 110 16 144 0" stroke={deep} strokeWidth="2.5" fill="none" />
    {([[24, 20, coral], [46, 25, blue], [70, 27, green], [95, 27, coral], [119, 24, blue], [140, 19, green]] as const).map(([x, y, fill]) =>
      <path key={x} d={`M${x - 8} ${y}h16l-8 14z`} fill={fill} />)}
    <rect x="46" y="46" width="72" height="78" rx="9" fill={white} />
    <path d="M46 55a9 9 0 0 1 9-9h54a9 9 0 0 1 9 9v9H46z" fill={coral} />
    <text x="82" y="103" textAnchor="middle" fontSize="32" fontWeight="700" fill={ink}>{day}</text>
    <path d="M64 113h36" stroke={butter} strokeWidth="5" strokeLinecap="round" />
    <g transform="translate(131 88)">
      <path d="M0-14v-7" stroke={ink} strokeWidth="2" />
      <ellipse rx="13" ry="14" fill={coral} />
      <path d="M-5-13q-5 13 0 26M5-13q5 13 0 26" stroke={white} strokeOpacity=".6" strokeWidth="1.8" fill="none" />
      <path d="M0 14v11" stroke={butter} strokeWidth="3" />
    </g>
  </> },
  "org-chart": { viewBox: "12 -4 140 140", draw: () => <>
    <path d="M82 46v18M36 82V64h92v18M82 64v18" stroke="#c79a3a" strokeWidth="4" fill="none" strokeLinejoin="round" />
    {([[82, 28, blue, ink], [36, 92, green, "#6b4636"], [82, 92, coral, ink], [128, 92, deep, "#8a8f98"]] as const).map(([x, y, coat, hair], i) => (
      <g key={`${x}-${y}`} transform={`translate(${x} ${y}) scale(${i ? 1 : 1.1})`}>
        <circle r="19" fill={white} />
        <path d="M-13 13c2-11 24-11 26 0a19 19 0 0 1-26 0z" fill={coat} />
        <circle cy="-4" r="7" fill={skin} />
        <path d="M-7.5-5c0-10 15-10 15 0-4-4-10-4-15 0z" fill={hair} />
      </g>
    ))}
  </> },
  help: { viewBox: "16 6 124 124", draw: () => <>
    <path d="M24 38l34-10v84l-34 10z" fill={white} />
    <path d="M58 28l36 10v84l-36-10z" fill={empty} />
    <path d="M94 38l34-10v84l-34 10z" fill={white} />
    <path d="M34 100V72h48V54h34v40" stroke={blue} strokeWidth="6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    {([[34, 100, coral], [58, 72, white], [82, 54, white], [116, 94, green]] as const).map(([x, y, fill]) =>
      <circle key={x} cx={x} cy={y} r="7" fill={fill} stroke={fill === white ? blue : white} strokeWidth="3.5" />)}
    <path d="M44 12h30a12 12 0 0 1 12 12v12a12 12 0 0 1-12 12H62l-12 10V48h-6a12 12 0 0 1-12-12V24a12 12 0 0 1 12-12z" fill={butter} />
    <path d="M53 26c1-8 13-8 13 0 0 5-6.5 4.5-6.5 9.5" stroke={ink} strokeWidth="4.5" fill="none" strokeLinecap="round" />
    <circle cx="59.5" cy="41.5" r="2.7" fill={ink} />
  </> },
}

/**
 * A feature's picture: an illustration for the personal services, its icon on a tinted square for the others. Every
 * picture is decoration, hidden from assistive technology. 全院行事曆 shows today's day of the month.
 */
export function FeatureArt({ feature, day, className = "" }: { feature: Feature; day: number; className?: string }) {
  const picture = pictures[feature.slug]
  const Icon = featureIcons[feature.icon]
  return (
    <span className={`${styles.art} ${className}`} data-tone={tones[feature.slug] ?? "sky"} data-kind={picture ? "picture" : "icon"} aria-hidden="true">
      {picture ? <svg viewBox={picture.viewBox} focusable="false">{picture.draw(day)}</svg> : <Icon size={23} />}
    </span>
  )
}
