import type { ReactNode } from "react"
import { HospitalMarkPaths } from "./hospital-mark"
import type { Daylight } from "../lib/daylight"
import styles from "./home-scene.module.css"

const width = 1920

/** A fixed sequence, so the stars and the lit windows stay where they are on every visit. */
function sequence(seed: number) {
  let value = seed
  return () => (value = (value * 16807) % 2147483647) / 2147483647
}

const next = sequence(7)
const stars = Array.from({ length: 46 }, () => ({
  x: Math.round(next() * width), y: Math.round(next() * 48), r: Math.round((0.6 + next() * 0.8) * 10) / 10,
}))

/** Rows of windows; about half are lit once the light goes. */
function windows(x: number, y: number, columns: number, rows: number, dy: number, w: number, h: number, lit: number) {
  return Array.from({ length: columns * rows }, (_, i) => ({
    x: x + (i % columns) * 25, y: y + Math.floor(i / columns) * dy, w, h, lit: next() < lit,
  }))
}
const panes = [...windows(1016, 122, 6, 4, 24, 15, 15, 0.55), ...windows(1206, 150, 6, 2, 28, 16, 17, 0.5)]

const clouds = [[430, 12, 0.5], [820, 8, 0.42], [1290, 8, 0.4], [1450, 12, 0.55], [1760, 10, 0.45], [150, 14, 0.5]]
const trees = [[330, 0.42], [352, 0.32], [560, 0.36], [700, 0.45], [722, 0.34], [905, 0.36], [1090, 0.44], [1105, 0.34],
  [1322, 0.46], [1342, 0.34], [1400, 0.38], [1560, 0.44], [1584, 0.34], [1720, 0.4], [90, 0.42], [210, 0.34]]

/**
 * The hospital grounds behind the top of the home page, in the light of the time of day. Pure background: it takes no
 * room, no pointer and no place in the accessibility tree. Screens wider than the drawing see its sides mirrored.
 */
export function HomeScene({ time }: { time: Daylight }) {
  return (
    <div className={styles.scene} data-time={time} aria-hidden="true">
      <svg viewBox={`0 0 ${width} 130`} focusable="false">
        <g id="scene-stars" className={styles.stars}>
          {stars.map(({ x, y, r }, i) => <circle key={i} cx={x} cy={y} r={r} />)}
        </g>
        <Mirrored href="#scene-stars" />
        <circle cx="1010" cy="29" r="21" fill="var(--glow)" opacity=".6" />
        <circle cx="1010" cy="29" r="13" fill="var(--sun)" />
        {clouds.map(([x, y, scale]) => (
          <path key={x} transform={`translate(${x} ${y}) scale(${scale})`} fill="var(--cloud)"
            d="M10 40a16 16 0 0 1 2-32 26 26 0 0 1 48-6 19 19 0 0 1 30 14 13 13 0 0 1 0 24z" />
        ))}
        <g id="scene-land">
          <path d="M0 52c140-18 260-20 400-8s220 8 360-6 200 12 330 14 240-4 380-16 220-4 290 2 110 4 160 0V76H0z" fill="var(--hill-far)" />
          <path d="M0 66c200-14 330-12 520-5s330-10 540-4 420 6 860-5V76H0z" fill="var(--hill-near)" />
          <path d="M0 104c300 22 620 14 960 4s640 8 960-10V73.5H0z" fill="var(--ground)" />
          {trees.map(([x, size]) => <Tree key={x} x={x} scale={size * 0.85} />)}
        </g>
        <Mirrored href="#scene-land" />
        <g transform="translate(779 -11.7) scale(.34)">
          <Hospital />
          <Ambulance />
          <Person x={1008} y={257} coat="#fff" trousers="#386da7" hair="#3b2f2c">
            <path d="M-3-39l3 6 3-6" stroke="#2b7565" strokeWidth="2.5" fill="none" />
          </Person>
          <Person x={1032} y={259} coat="#7cc3b2" trousers="#2b7565" hair="#5a3b2e">
            <rect x="8" y="-30" width="9" height="11" rx="2" fill="#f6c98f" />
          </Person>
          <Person x={1180} y={259} coat="#f0a987" trousers="#4a5a6d" hair="#2d2a2e">
            <path d="M-10-34l-3 14" stroke="#4a5a6d" strokeWidth="4" strokeLinecap="round" />
          </Person>
        </g>
      </svg>
    </div>
  )
}

/** The sides overlap the drawing by a unit, so no hairline shows where they meet on a scaled screen. */
function Mirrored({ href }: { href: string }) {
  return (
    <>
      <use href={href} transform="translate(1 0) scale(-1 1)" />
      <use href={href} transform={`translate(${width * 2 - 1} 0) scale(-1 1)`} />
    </>
  )
}

function Tree({ x, scale }: { x: number; scale: number }) {
  return (
    <g transform={`translate(${x} 75) scale(${Math.round(scale * 1000) / 1000})`} fill="var(--ground)">
      <rect x="-3" y="-20" width="6" height="22" fill="#7a6a5e" />
      <circle cy="-38" r="22" />
      <circle cx="-13" cy="-26" r="14" />
      <circle cx="14" cy="-27" r="15" />
      <path d="M-9-46a16 16 0 0 1 14-7" stroke="#fff" strokeOpacity=".35" strokeWidth="4" fill="none" strokeLinecap="round" />
    </g>
  )
}

function Hospital() {
  return (
    <g>
      <rect x="1000" y="62" width="190" height="190" rx="5" fill="var(--wall)" />
      <rect x="1166" y="62" width="24" height="190" fill="var(--wall-shade)" />
      <rect x="1014" y="50" width="120" height="14" rx="3" fill="var(--wall-shade)" />
      <rect x="1190" y="128" width="170" height="124" rx="4" fill="var(--wall)" />
      <rect x="1190" y="128" width="170" height="9" fill="#a6d6cb" />
      <rect x="1000" y="62" width="190" height="9" rx="4" fill="#a9bede" />
      {panes.map(({ x, y, w, h, lit }) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={w} height={h} rx="2" fill={lit ? "var(--window-lit)" : "var(--window)"} />
      ))}
      <rect x="1062" y="74" width="66" height="40" rx="6" fill="#fff" />
      <g transform="translate(1080 78) scale(.8)"><HospitalMarkPaths /></g>
      <rect x="1060" y="218" width="74" height="34" fill="var(--window-lit)" />
      <path d="M1097 218v34M1078 218v34M1116 218v34" stroke="#386da7" strokeWidth="2" />
      <path d="M1046 218h102l-8-12h-86z" fill="#386da7" />
      <path d="M1206 252v-32h42v32M1262 252v-32h42v32M1316 252v-32h34v32" fill="#b9cce4" stroke="#8fabd0" strokeWidth="3" />
    </g>
  )
}

function Ambulance() {
  return (
    <g transform="translate(1236 218)">
      <path d="M0 8a6 6 0 0 1 6-6h52l18 16v18H0z" fill="#fff" stroke="#7f9cc0" strokeWidth="2" />
      <path d="M0 24h76v6H0z" fill="#e58a6a" />
      <path d="M57 7l13 12H57z" fill="#81a9dc" />
      <rect x="12" y="-3" width="14" height="5" rx="2" fill="#e58a6a" />
      {[16, 60].map((x) => (
        <g key={x}>
          <circle cx={x} cy="37" r="7" fill="#2c3d50" />
          <circle cx={x} cy="37" r="2.5" fill="#fff" />
        </g>
      ))}
    </g>
  )
}

function Person({ x, y, coat, trousers, hair, children }: {
  x: number
  y: number
  coat: string
  trousers: string
  hair: string
  children: ReactNode
}) {
  return (
    <g transform={`translate(${x} ${y}) scale(.72)`}>
      <path d="M-5-16h4v16h-4zM2-16h4l1 16h-4z" fill={trousers} />
      <path d="M-8-38c0-6 16-6 16 0l2 24h-20z" fill={coat} />
      <circle cy="-49" r="7.5" fill="#f2c9ab" />
      <path d="M-8-49c-1-12 17-12 16 0-3-4-10-5-16 0z" fill={hair} />
      {children}
    </g>
  )
}
