import type { ReactNode } from "react"
import { pictures } from "./feature-art"

// 使用說明's own drawings, in the palette of the feature pictures. All of it is decoration, hidden from assistive technology.
const white = "#fff"
const deep = "#2b598b"
const blue = "#386da7"
const mist = "#a9bede"
const pale = "#dfeaf7"
const mint = "#a6d6cb"
const green = "#2b7565"
const butter = "#f5c451"
const coral = "#e58a6a"
const ink = "#2c3d50"
const skin = "#f2c9ab"
const wood = "#f2d9c4"

const times = (count: number, draw: (index: number) => ReactNode) => Array.from({ length: count }, (_, index) => draw(index))

type Point = [x: number, y: number]

/** Someone standing with their feet at 0,0, about 145 tall; the hands go where they are told. */
function Person({ x, y, scale = 1, flip = false, hair, cut, top, legs = ink, left = [-24, -50], right = [24, -50], children }: {
  x: number; y: number; scale?: number; flip?: boolean
  hair: string; cut: "short" | "bob" | "bun"; top: string; legs?: string
  left?: Point; right?: Point
  /** What they wear over the top, drawn before the arms. */
  children?: ReactNode
}) {
  const arm = (side: 1 | -1, [handX, handY]: Point) => (
    <g key={side}>
      <path d={`M${side * 17}-92Q${side * 17 + (handX - side * 17) * 0.35 + side * 7} ${(-92 + handY) / 2 + 10} ${handX} ${handY}`}
        stroke={top} strokeWidth="11" fill="none" strokeLinecap="round" />
      <circle cx={handX} cy={handY} r="6" fill={skin} />
    </g>
  )
  return (
    <g transform={`translate(${x} ${y}) scale(${flip ? -scale : scale} ${scale})`}>
      {cut === "bob" && <path d="M-17-128a17 17 0 0 1 34 0v17a5 5 0 0 1-5 5h-24a5 5 0 0 1-5-5z" fill={hair} />}
      {cut === "bun" && <circle cx="-9" cy="-145" r="8" fill={hair} />}
      <path d="M-8-50v44M8-50v44" stroke={legs} strokeWidth="12" strokeLinecap="round" />
      <path d="M-15-3h13M3-3h13" stroke={ink} strokeWidth="7" strokeLinecap="round" />
      <path d="M-22-86a17 17 0 0 1 17-17H5a17 17 0 0 1 17 17v42h-44z" fill={top} />
      <path d="M-6-114H6v9a6 6 0 0 1-12 0z" fill="#e6b596" />
      <circle cy="-125" r="14.5" fill={skin} />
      <path d={cut === "short" ? "M-16-125c-2-24 34-24 32 0-3-8-10-9-14-9-8 1-15 2-18 9z" : "M-16-122c-3-27 35-27 32 0-4-6-7-10-9-14-5 6-15 8-23 14z"} fill={hair} />
      <circle cx="-5" cy="-123" r="1.7" fill={ink} />
      <circle cx="5" cy="-123" r="1.7" fill={ink} />
      <path d="M-4.5-117q4.5 4 9 0" stroke={ink} strokeWidth="1.8" fill="none" strokeLinecap="round" />
      {children}
      {arm(-1, left)}
      {arm(1, right)}
    </g>
  )
}

const collar = <path d="M-8-103L0-92l8-11" stroke={white} strokeWidth="4" fill="none" strokeLinejoin="round" />
const badge = <g><path d="M-6-102L6-82 M6-102L6-82" stroke={butter} strokeWidth="1.8" fill="none" /><rect x="1" y="-83" width="11" height="14" rx="2" fill={white} /><path d="M4-74h5" stroke={mist} strokeWidth="2" /></g>
const tie = <g><path d="M-8-103L0-95l8-8" fill={white} /><path d="M-3-96h6l-1.5 5 3.5 20-5 6-5-6L-1.5-91z" fill={coral} /></g>

const officeWorker = (props: { x: number; y: number; scale?: number; flip?: boolean; left?: Point; right?: Point }) =>
  <Person hair="#6b4636" cut="short" top={blue} {...props}>{tie}</Person>
const nurse = (props: { x: number; y: number; scale?: number; flip?: boolean; left?: Point; right?: Point }) =>
  <Person hair={ink} cut="bun" top="#6fb8a8" legs="#5aa293" {...props}>{collar}{badge}</Person>
const headNurse = (props: { x: number; y: number; scale?: number; flip?: boolean; left?: Point; right?: Point }) =>
  <Person hair="#4b3a33" cut="bob" top={deep} {...props}>{collar}{badge}</Person>

/** The platform everyone stands on: its top edge is at y 232. */
const platform = <g>
  <rect x="14" y="232" width="532" height="20" rx="6" fill="#c6d6e8" />
  <path d="M14 238a6 6 0 0 1 6-6h520a6 6 0 0 1 6 6z" fill={butter} />
</g>

const cloud = (x: number, y: number, scale = 1) =>
  <path transform={`translate(${x} ${y}) scale(${scale})`} d="M0 0a11 11 0 0 1 4-21 17 17 0 0 1 32-4 13 13 0 0 1 14 25z" fill={white} />

const plant = (x: number, y: number) => <g transform={`translate(${x} ${y})`}>
  <path d="M0-22C-4-46-20-48-24-54c14-2 24 8 24 20 0-16 10-28 24-30-2 18-14 24-24 42z" fill={green} />
  <path d="M0-20c-2-20 2-38 4-46 10 14 6 30-4 46z" fill="#4c9a86" />
  <path d="M-14-24h28l-4 24h-20z" fill={coral} />
</g>

const scenes: Record<string, () => ReactNode> = {
  // The phone answers for the computer: a green tick travels from one to the other.
  login: () => <>
    {cloud(60, 60, 1.1)}{cloud(480, 48, 0.9)}
    {platform}
    <rect x="352" y="176" width="16" height="42" fill={mist} />
    <rect x="322" y="216" width="76" height="16" rx="5" fill={mist} />
    <rect x="272" y="60" width="176" height="122" rx="12" fill={ink} />
    <rect x="281" y="69" width="158" height="104" rx="6" fill={white} />
    <rect x="281" y="69" width="158" height="18" rx="6" fill={pale} />
    <g transform="translate(330 95)" fill={ink}>
      <path d="M0 0h22v22H0zM38 0h22v22H38zM0 38h22v22H0z" />
      <path d="M6 6h10v10H6zM44 6h10v10H44zM6 44h10v10H6z" fill={white} />
      {([[28, 0], [28, 12], [0, 28], [12, 28], [28, 28], [40, 28], [52, 34], [28, 42], [40, 46], [52, 52], [34, 54]] as Point[]).map(([x, y]) =>
        <rect key={`${x}-${y}`} x={x} y={y} width="7" height="7" />)}
    </g>
    <path d="M206 118c22-26 36-30 58-26" stroke={green} strokeWidth="4" strokeDasharray="2 10" strokeLinecap="round" fill="none" />
    {officeWorker({ x: 128, y: 232, scale: 1.12, right: [42, -88], left: [-23, -52] })}
    <g transform="rotate(10 186 128)">
      <rect x="166" y="96" width="38" height="68" rx="7" fill={ink} />
      <rect x="170" y="102" width="30" height="55" rx="3" fill="#eafaf1" />
      <circle cx="185" cy="124" r="11" fill="#2fae62" />
      <path d="M180 124l4 4 7-8" stroke={white} strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M176 144h18" stroke={mint} strokeWidth="5" strokeLinecap="round" />
    </g>
    {plant(494, 232)}
  </>,
  // An ID card as tall as its owner, corrected with a pencil.
  profile: () => <>
    {cloud(70, 66)}{cloud(484, 74, 0.8)}
    {platform}
    <path d="M318-6l18 44 18-44" stroke={coral} strokeWidth="10" fill="none" />
    <rect x="232" y="38" width="208" height="178" rx="18" fill={white} />
    <rect x="312" y="30" width="48" height="16" rx="8" fill={ink} />
    <rect x="252" y="66" width="66" height="78" rx="12" fill="#f9d8c9" />
    <circle cx="285" cy="98" r="14" fill={skin} />
    <path d="M270 97c-1-22 31-22 30 0-8-6-20-7-30 0z" fill={ink} />
    <path d="M260 144c2-32 48-32 50 0z" fill={blue} />
    <path d="M338 80h78M338 102h52" stroke={mist} strokeWidth="9" strokeLinecap="round" />
    <path d="M338 128h64" stroke={coral} strokeWidth="9" strokeLinecap="round" />
    <path d="M254 168h160M254 190h104" stroke={pale} strokeWidth="9" strokeLinecap="round" />
    <circle cx="430" cy="206" r="21" fill={mint} stroke={white} strokeWidth="5" />
    <path d="M420 206l7 7 13-14" stroke={green} strokeWidth="5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <Person x={150} y={232} scale={1.12} hair="#6b4636" cut="bob" top="#d9785a" right={[52, -92]} left={[34, -70]} />
    <g transform="translate(236 118) rotate(150)">
      <path d="M0 0l16-9h74v18H16z" fill={butter} /><path d="M0 0l16-9v18z" fill={wood} /><path d="M0 0l7-4v8z" fill={ink} />
      <rect x="90" y="-9" width="15" height="18" rx="4" fill={coral} />
    </g>
    {plant(502, 232)}
  </>,
  // A whole month of the same shift, set from one desk.
  office: () => <>
    <rect x="66" y="32" width="118" height="98" rx="8" fill={white} />
    <rect x="74" y="40" width="102" height="82" rx="4" fill="#cfe4fa" />
    <circle cx="150" cy="64" r="12" fill={butter} />
    <path d="M74 122v-18c18-18 34-18 52-4 16-12 34-10 50 4v18z" fill={mint} />
    <path d="M125 40v82" stroke={white} strokeWidth="6" />
    {platform}
    {officeWorker({ x: 200, y: 236, scale: 1.2, right: [42, -60], left: [16, -56] })}
    <rect x="96" y="176" width="372" height="12" rx="5" fill="#c79a78" />
    <path d="M118 188v44M446 188v44" stroke="#a87c5c" strokeWidth="10" />
    <rect x="352" y="160" width="14" height="16" fill={mist} /><rect x="330" y="170" width="58" height="7" rx="3" fill={mist} />
    <rect x="268" y="40" width="184" height="122" rx="12" fill={ink} />
    <rect x="277" y="49" width="166" height="104" rx="6" fill={white} />
    <rect x="277" y="49" width="166" height="17" rx="6" fill={blue} />
    {times(28, (i) => {
      const off = i % 7 === 0 || i % 7 === 6
      return <rect key={i} x={286 + (i % 7) * 21.5} y={73 + Math.floor(i / 7) * 19.5} width="17" height="14" rx="4" fill={off ? mint : i > 24 ? "#fdf1ea" : mist}
        stroke={i > 24 && !off ? coral : "none"} strokeWidth="2" />
    })}
    <path d="M118 158h22v13a5 5 0 0 1-5 5h-12a5 5 0 0 1-5-5zM140 162h6v8h-6" fill={coral} stroke={coral} strokeWidth="3" />
    {plant(510, 232)}
  </>,
  // One day off is asked for; the other days wait for the ward's roster.
  nursing: () => <>
    <path d="M94 36a26 26 0 1 0 14 38 22 22 0 0 1-14-38z" fill="#fbe8b5" />
    {cloud(462, 60)}
    {platform}
    <rect x="236" y="36" width="224" height="180" rx="16" fill={white} />
    <path d="M236 52a16 16 0 0 1 16-16h192a16 16 0 0 1 16 16v18H236z" fill={green} />
    <path d="M288 26v22M408 26v22" stroke={ink} strokeWidth="8" strokeLinecap="round" />
    {times(20, (i) => i === 7 || i === 8 ? null :
      <rect key={i} x={250 + (i % 5) * 40} y={82 + Math.floor(i / 5) * 32} width="34" height="25" rx="7" fill="none" stroke={mist} strokeWidth="2.5" strokeDasharray="5 5" />)}
    <rect x="328" y="108" width="80" height="37" rx="11" fill={mint} stroke={green} strokeWidth="3.5" />
    <circle cx="368" cy="126" r="8" fill={butter} />
    {times(8, (i) => <path key={i} d="M368 114v-3" transform={`rotate(${i * 45} 368 126)`} stroke="#c98a12" strokeWidth="3" strokeLinecap="round" />)}
    {nurse({ x: 150, y: 232, scale: 1.12, right: [66, -102], left: [-23, -50] })}
    <path d="M230 124l84 2" stroke={green} strokeWidth="4" strokeDasharray="2 10" strokeLinecap="round" />
    {plant(504, 232)}
  </>,
  // The ward's board, filled in card by card.
  manager: () => <>
    {platform}
    <path d="M214 216v16M488 216v16" stroke={ink} strokeWidth="8" />
    <rect x="182" y="22" width="338" height="196" rx="14" fill={deep} />
    <rect x="193" y="33" width="316" height="174" rx="7" fill={white} />
    {times(5, (row) => <g key={row}>
      <circle cx="210" cy={52 + row * 33} r="9" fill={[coral, blue, green, butter, "#8a8f98"][row]} />
      {times(9, (column) => {
        const card = "DDEOEDDONNEODDEOEEDOENNODDDEEOODN"[(row * 7 + column) % 33]
        const empty = (row === 1 && column < 3) || (row === 3 && column > 5) || (row === 4 && column > 3)
        return <rect key={column} x={227 + column * 31} y={41 + row * 33} width="25" height="22" rx="6"
          fill={empty ? "#f4f8fd" : card === "D" ? "#cfe4fa" : card === "E" ? "#fbe8b5" : card === "N" ? blue : mint}
          stroke={empty ? mist : "none"} strokeWidth="2" strokeDasharray="4 4" />
      })}
    </g>)}
    {headNurse({ x: 108, y: 232, scale: 1.16, right: [82, -118], left: [-23, -56] })}
    <rect x="198" y="72" width="29" height="25" rx="6" fill="#fbe8b5" stroke={coral} strokeWidth="3.5" transform="rotate(-9 212 84)" />
  </>,
  // Three people, one platform.
  roster: () => <>
    {cloud(60, 58)}{cloud(456, 50, 1.1)}
    {platform}
    <path d="M280 46v186" stroke={ink} strokeWidth="7" />
    <path d="M196 44h150l18 17-18 17H196a6 6 0 0 1-6-6V50a6 6 0 0 1 6-6z" fill={blue} />
    <path d="M364 88H214l-18 17 18 17h150a6 6 0 0 0 6-6V94a6 6 0 0 0-6-6z" fill={green} />
    <path d="M208 61h96M236 105h96" stroke={white} strokeWidth="7" strokeLinecap="round" />
    {officeWorker({ x: 118, y: 232, scale: 1.1, right: [34, -76], left: [-23, -52] })}
    <g transform="rotate(-8 162 150)"><rect x="146" y="130" width="34" height="42" rx="5" fill={white} /><path d="M153 142h20M153 151h20M153 160h12" stroke={mist} strokeWidth="4" strokeLinecap="round" /></g>
    {nurse({ x: 406, y: 232, scale: 1.1, left: [-25, -50], right: [22, -112] })}
    {headNurse({ x: 490, y: 232, scale: 1.1, left: [-20, -66], right: [16, -62] })}
    <g transform="rotate(4 490 160)"><rect x="470" y="146" width="40" height="30" rx="5" fill={ink} /><rect x="474" y="150" width="32" height="22" rx="3" fill={pale} /><path d="M479 157h22M479 164h14" stroke={blue} strokeWidth="3.5" strokeLinecap="round" /></g>
  </>,
}

/** The large drawing of a guide, on a 560 × 260 board. */
export function HelpScene({ name, className }: { name: string; className?: string }) {
  return <svg className={className} viewBox="0 0 560 260" aria-hidden="true" focusable="false">{(scenes[name] ?? scenes.roster)()}</svg>
}

/**
 * The entrance hall of 使用說明: 烏日's service desk, with the train coming in from the right. Its left half stays sky and
 * platform for the words; `data-help-train` is what drives in.
 */
export function StationScene({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 1200 340" preserveAspectRatio="xMaxYMax slice" aria-hidden="true" focusable="false">
      <circle cx="1052" cy="66" r="27" fill={butter} />
      {cloud(620, 82, 1.2)}{cloud(872, 60, 1.5)}{cloud(1122, 116, 0.9)}{cloud(330, 60, 0.9)}
      <path d="M0 246c120-38 240-44 380-18 120-50 250-66 390-22 130-46 290-44 430 4v70H0z" fill="#cbe6dd" />
      <path d="M0 264c170-28 330-18 470-6 190-36 420-32 730-6v40H0z" fill="#b3dace" />
      <rect y="258" width="1200" height="13" fill="#d5e0ec" />
      <g data-help-train>
        <path d="M846 256c10-40 58-74 122-74h330v82H862c-12 0-18-2-16-8z" fill={white} />
        <path d="M850 246h450v9H846z" fill="#e2783f" />
        <path d="M1300 238H856l-6 8h450z" fill={ink} />
        <path d="M892 212c12-10 28-17 46-20l-8 24h-42z" fill={ink} />
        {times(9, (i) => <rect key={i} x={962 + i * 38} y="198" width="26" height="19" rx="5" fill="#7fa3cc" />)}
        <path d="M950 182v82M1112 182v82" stroke="#cdd8e4" strokeWidth="3" />
      </g>
      <rect y="284" width="1200" height="56" fill="#d9e4f0" />
      <rect y="284" width="1200" height="8" fill={butter} />
      <path d="M0 316h1200" stroke={white} strokeWidth="3" strokeDasharray="60 10" />
      <path d="M598 86v200M800 86v200" stroke={mist} strokeWidth="8" />
      <rect x="574" y="70" width="250" height="44" rx="9" fill={deep} />
      <circle cx="600" cy="92" r="12" fill={butter} />
      <path d="M600 90v7M600 86v.1" stroke={ink} strokeWidth="4" strokeLinecap="round" />
      <text x="704" y="100" textAnchor="middle" fontSize="23" fontWeight="700" letterSpacing="5" fill={white}>人資服務台</text>
      <Person x={716} y={306} scale={1.08} hair={ink} cut="bun" top={blue} left={[-40, -96]} right={[26, -66]}>{collar}{badge}</Person>
      <path d="M640 232h144a8 8 0 0 1 8 8v68H632v-68a8 8 0 0 1 8-8z" fill={white} />
      <rect x="622" y="226" width="180" height="13" rx="6" fill={blue} />
      <circle cx="712" cy="273" r="20" fill={pale} />
      <path d="M712 270v13M712 261v.1" stroke={blue} strokeWidth="6" strokeLinecap="round" />
      <g data-help-traveller>
      <Person x={536} y={318} scale={1.08} hair="#6b4636" cut="short" top={coral} right={[40, -92]} left={[-22, -52]} />
      <g transform="rotate(8 586 214)"><rect x="570" y="194" width="35" height="28" rx="4" fill={white} /><path d="M576 214l7-12 8 6 8-10" stroke={blue} strokeWidth="3.5" fill="none" strokeLinejoin="round" /></g>
      <rect x="474" y="272" width="34" height="42" rx="6" fill={green} /><path d="M484 272v-14h14v14M483 280v28M499 280v28" stroke={ink} strokeWidth="3.5" fill="none" />
      <circle cx="482" cy="317" r="4" fill={ink} /><circle cx="500" cy="317" r="4" fill={ink} />
      </g>
      {plant(836, 306)}
    </svg>
  )
}

/** The small train that rides beside the steps, seen from above its nose. */
export function RailTrain({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 28 44" aria-hidden="true" focusable="false">
      <path d="M5 4h18a2 2 0 0 1 2 2v20c0 9-5 16-11 16S3 35 3 26V6a2 2 0 0 1 2-2z" fill={white} stroke="currentColor" strokeWidth="2.5" />
      <path d="M8 27h12c0 5-3 9-6 9s-6-4-6-9z" fill={ink} />
      <path d="M8 10h12M8 16h12" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <path d="M4 22h20" stroke="#e2783f" strokeWidth="2.5" />
    </svg>
  )
}

/** Pictures of the topics no card of the home page has, on the same 160 × 120 boards. */
const topics: typeof pictures = {
  login: { viewBox: "20 0 120 120", draw: () => <>
    <rect x="46" y="8" width="62" height="106" rx="12" fill={ink} />
    <rect x="52" y="17" width="50" height="86" rx="5" fill={white} />
    <path d="M77 30l18 7v13c0 12-8 19-18 23-10-4-18-11-18-23V37z" fill={mint} />
    <path d="M69 51l6 6 11-12" stroke={green} strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M62 86h30" stroke={mist} strokeWidth="7" strokeLinecap="round" />
    <g transform="translate(112 84)"><circle r="11" fill="none" stroke={butter} strokeWidth="7" /><path d="M9 9l19 19M20 20l6-6" stroke={butter} strokeWidth="7" strokeLinecap="round" /></g>
  </> },
  line: { viewBox: "20 4 120 120", draw: () => <>
    <path d="M40 22h72a14 14 0 0 1 14 14v36a14 14 0 0 1-14 14H76l-20 18V86H40a14 14 0 0 1-14-14V36a14 14 0 0 1 14-14z" fill="#3cb371" />
    <path d="M44 44h60M44 60h40" stroke={white} strokeWidth="7" strokeLinecap="round" />
    <path d="M100 100c6-6 4-14 5-20 2-10 24-10 26 0 1 6-1 14 5 20z" fill={butter} /><circle cx="118" cy="105" r="6" fill={ink} /><circle cx="130" cy="78" r="9" fill={coral} />
  </> },
  leave: { viewBox: "20 0 120 120", draw: () => <>
    <rect x="30" y="20" width="84" height="88" rx="11" fill={white} />
    <path d="M30 31a11 11 0 0 1 11-11h62a11 11 0 0 1 11 11v11H30z" fill={green} />
    <path d="M52 12v14M92 12v14" stroke={ink} strokeWidth="5" strokeLinecap="round" />
    <path d="M44 66c0-20 56-20 56 0z" fill={coral} /><path d="M62 66c0-20 20-20 20 0z" fill="#fdf1ea" /><path d="M72 50v46" stroke={ink} strokeWidth="4" strokeLinecap="round" />
    <path d="M46 97h52" stroke={butter} strokeWidth="7" strokeLinecap="round" />
    <circle cx="120" cy="92" r="17" fill={mint} /><path d="M112 92l6 6 10-11" stroke={green} strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </> },
  swap: pictures.leave,
  approvals: { viewBox: "20 0 120 120", draw: () => <>
    <rect x="32" y="18" width="78" height="94" rx="9" fill={white} /><rect x="54" y="10" width="34" height="17" rx="6" fill={ink} />
    <path d="M46 46h36M46 62h50M46 78h28" stroke={mist} strokeWidth="6" strokeLinecap="round" />
    <path d="M100 58h20v20l8 12H92l8-12z" fill={coral} /><rect x="86" y="92" width="48" height="13" rx="4" fill={deep} />
  </> },
  "unit-attendance": { viewBox: "20 0 120 120", draw: () => <>
    <rect x="28" y="18" width="104" height="82" rx="10" fill={white} />
    {([[46, 40, coral], [46, 62, blue], [46, 84, green]] as const).map(([x, y, fill]) => <g key={y}><circle cx={x} cy={y} r="8" fill={fill} />
      {times(4, (i) => <rect key={i} x={62 + i * 16} y={y - 6} width="12" height="12" rx="4" fill={(i + y) % 5 === 1 ? butter : mint} />)}</g>)}
  </> },
  "monthly-report": { viewBox: "20 0 120 120", draw: () => <>
    <rect x="34" y="12" width="82" height="100" rx="9" fill={white} /><path d="M46 28h34" stroke={mist} strokeWidth="6" strokeLinecap="round" />
    <path d="M52 94V66M70 94V48M88 94V74M106 94V56" stroke={blue} strokeWidth="10" /><path d="M46 98h64" stroke={ink} strokeWidth="4" strokeLinecap="round" />
    <circle cx="116" cy="34" r="15" fill={butter} /><path d="M116 34V19a15 15 0 0 1 13 22z" fill={coral} />
  </> },
}

/** A topic's small picture: the one of its home page card where it has one. */
export function TopicArt({ slug, day, className }: { slug: string; day: number; className?: string }) {
  const picture = topics[slug] ?? pictures[slug]
  return picture && <svg className={className} viewBox={picture.viewBox} aria-hidden="true" focusable="false">{picture.draw(day)}</svg>
}
