import type { ReactNode } from "react"
import type { HolidayTheme, Season } from "../lib/hospital-calendar"

// Drawn in the site's blues with one warm accent; every picture is decoration, hidden from assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

export function SeasonArt({ season, className }: { season: Season; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-season-art={season}>
      <circle cx="80" cy="62" r="54" fill={pale} />
      {season === "spring" && <Spring />}
      {season === "summer" && <Summer />}
      {season === "autumn" && <Autumn />}
      {season === "winter" && <Winter />}
    </svg>
  )
}

function Blossom({ x, y, r = 7, fill = blush }: { x: number; y: number; r?: number; fill?: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <g data-art-float>
        {[0, 72, 144, 216, 288].map((angle) => (
          <ellipse key={angle} cx="0" cy={-r * 0.62} rx={r * 0.48} ry={r * 0.62} fill={fill} stroke={warm} strokeWidth="1"
            transform={`rotate(${angle})`} />
        ))}
        <circle r={r * 0.28} fill={warm} />
      </g>
    </g>
  )
}

function Spring() {
  return (
    <g>
      <circle cx="118" cy="34" r="13" fill="#fff" stroke={mist} strokeWidth="2" />
      <path d="M22 98c22-10 40-26 56-46m-30 30c8 2 18 0 28-6m-6-12c4-8 12-14 22-16" fill="none" stroke={ink}
        strokeWidth="4" strokeLinecap="round" />
      <Blossom x={78} y={50} r={9} />
      <Blossom x={102} y={36} />
      <Blossom x={52} y={80} r={8} />
      <Blossom x={76} y={76} r={6} fill="#fff" />
      <path d="M30 104h100" stroke={mist} strokeWidth="3" strokeLinecap="round" />
    </g>
  )
}

function Summer() {
  return (
    <g>
      <g data-art-float>
        <circle cx="80" cy="44" r="18" fill="#fff" stroke={warm} strokeWidth="3" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
          <path key={angle} d="M80 16v-8" stroke={warm} strokeWidth="3" strokeLinecap="round"
            transform={`rotate(${angle} 80 44)`} />
        ))}
      </g>
      <path d="M26 84c10-6 18-6 27 0s18 6 27 0 18-6 27 0 18 6 27 0" fill="none" stroke={blue} strokeWidth="4"
        strokeLinecap="round" />
      <path d="M36 98c10-6 18-6 27 0s18 6 27 0 18-6 27 0" fill="none" stroke={sky} strokeWidth="4" strokeLinecap="round" />
      <path d="M104 74h22l-6 7h-12z" fill={ink} />
      <path d="M115 74V54l10 18z" fill={mist} stroke={blue} strokeWidth="1.5" strokeLinejoin="round" />
    </g>
  )
}

function Leaf({ x, y, angle, fill }: { x: number; y: number; angle: number; fill: string }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${angle})`}>
      <g data-art-float>
        <path d="M0-12C8-6 8 6 0 12-8 6-8-6 0-12z" fill={fill} />
        <path d="M0-10v20" stroke="#fff" strokeWidth="1.2" />
      </g>
    </g>
  )
}

function Autumn() {
  return (
    <g>
      <circle cx="96" cy="44" r="20" fill="#fff" stroke={mist} strokeWidth="3" />
      <circle cx="90" cy="40" r="3" fill={mist} />
      <circle cx="102" cy="50" r="2.5" fill={mist} />
      <path d="M40 58c4-8 14-10 20-4 6-6 18-2 18 8H36c0-2 1-3 4-4z" fill="#fff" stroke={sky} strokeWidth="2" />
      <Leaf x={48} y={86} angle={-30} fill={warm} />
      <Leaf x={72} y={96} angle={20} fill={blue} />
      <Leaf x={98} y={88} angle={-60} fill={sky} />
      <Leaf x={120} y={98} angle={40} fill={warm} />
    </g>
  )
}

function Flake({ x, y, size }: { x: number; y: number; size: number }) {
  return (
    <g transform={`translate(${x} ${y})`} stroke={blue} strokeWidth="2" strokeLinecap="round">
      <g data-art-float>
        {[0, 60, 120].map((angle) => <path key={angle} d={`M0 ${-size}V${size}`} transform={`rotate(${angle})`} />)}
      </g>
    </g>
  )
}

function Winter() {
  return (
    <g>
      <path d="M18 104l34-44 22 26 18-20 50 38z" fill="#fff" stroke={sky} strokeWidth="3" strokeLinejoin="round" />
      <path d="M44 70l8-10 8 10-4-1-4 4-4-4z" fill={mist} />
      <path d="M84 72l8-6 8 8-4 0-4 3z" fill={mist} />
      <Flake x={46} y={34} size={7} />
      <Flake x={84} y={22} size={5} />
      <Flake x={118} y={40} size={8} />
      <circle cx="122" cy="80" r="9" fill="#fff" stroke={blue} strokeWidth="2" />
      <circle cx="122" cy="64" r="6" fill="#fff" stroke={blue} strokeWidth="2" />
      <path d="M118 60h8" stroke={warm} strokeWidth="3" strokeLinecap="round" />
    </g>
  )
}

/** Small line icons for holidays, 24 by 24 in the current colour. */
export function HolidayIcon({ theme, className, size = 22 }: { theme: HolidayTheme; className?: string; size?: number }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {iconPaths[theme]}
    </svg>
  )
}

const iconPaths: Record<HolidayTheme, ReactNode> = {
  lantern: <>
    <path d="M12 2v2M9 4h6" />
    <path d="M7 7c0-2 10-2 10 0 2 3 2 7 0 10 0 2-10 2-10 0-2-3-2-7 0-10z" />
    <path d="M12 6c-2 3-2 9 0 12M12 6c2 3 2 9 0 12" />
    <path d="M10 19.5h4M12 20v2" />
  </>,
  boat: <>
    <path d="M2 14h17l3-3" />
    <path d="M4 14c1 3 3 4 6 4h6c2 0 3-1 4-3" />
    <path d="M7 14l-2-5M12 14l-1-5M17 14l-1-5" />
    <path d="M2 21c2-1 3-1 5 0s3 1 5 0 3-1 5 0 3 1 5 0" />
  </>,
  moon: <>
    <circle cx="12" cy="10" r="7" />
    <circle cx="10" cy="8" r="1" />
    <circle cx="14.5" cy="12" r="1.2" />
    <path d="M4 20h4c1-1.5 3-1.5 4 0h8" />
  </>,
  willow: <>
    <path d="M3 4c6-1 12 0 18 2" />
    <path d="M7 4c-1 4-1 9 1 14M12 4.5c0 4 0 8 1.5 12M17 5c.5 3 .5 6 2 9" />
    <path d="M8 18l-1.5 1.5M13.5 16.5l1.5 1.5M19 14l1.5 1" />
  </>,
  pinwheel: <>
    <path d="M12 12V3l5 4z" />
    <path d="M12 12h9l-4 5z" />
    <path d="M12 12v9l-5-4z" />
    <path d="M12 12H3l4-5z" />
    <path d="M12 12l-1 10" />
  </>,
  book: <>
    <path d="M3 5c3-1 6-1 9 1 3-2 6-2 9-1v14c-3-1-6-1-9 1-3-2-6-2-9-1z" />
    <path d="M12 6v14" />
  </>,
  fireworks: <>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
    <path d="M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8" />
    <circle cx="12" cy="12" r="1.5" />
  </>,
  general: <>
    <path d="M5 21V4" />
    <path d="M5 4h11l-2 4 2 4H5" />
  </>,
}

export function EmptyDayArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false">
      <ellipse cx="60" cy="76" rx="44" ry="5" fill={pale} />
      <rect x="34" y="16" width="52" height="54" rx="8" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M34 30h52" stroke={sky} strokeWidth="2.5" />
      <path d="M46 12v8M74 12v8" stroke={blue} strokeWidth="3" strokeLinecap="round" />
      <path d="M48 46c6 8 18 8 24 0" fill="none" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <circle cx="50" cy="40" r="2" fill={blue} />
      <circle cx="70" cy="40" r="2" fill={blue} />
      <path d="M92 30c6-2 12 2 12 8-6 2-12-2-12-8z" fill={blush} stroke={warm} strokeWidth="1.5" />
      <path d="M20 50c4-4 10-4 12 2-4 4-10 3-12-2z" fill={mist} />
    </svg>
  )
}

/** The home page's announcements: a megaphone calling out over a notice board. */
export function AnnouncementArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false" data-announcement-art>
      <circle cx="64" cy="42" r="36" fill={pale} />
      <rect x="18" y="20" width="44" height="50" rx="7" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M28 34h24M28 44h18M28 54h22" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <circle cx="40" cy="20" r="4" fill={warm} />
      <path d="M66 44l22-14v32L66 50z" fill={blue} stroke={ink} strokeWidth="2" strokeLinejoin="round" />
      <rect x="58" y="42" width="10" height="10" rx="3" fill={ink} />
      <path d="M70 52l3 12h6l-2-10" fill={sky} stroke={ink} strokeWidth="2" strokeLinejoin="round" />
      <g data-art-float stroke={sky} strokeWidth="3" strokeLinecap="round" fill="none">
        <path d="M95 36c3 3 3 9 0 12" />
        <path d="M101 31c6 6 6 16 0 22" />
      </g>
      <path data-art-float d="M100 16c5-2 10 2 10 7-5 2-10-2-10-7z" fill={blush} stroke={warm} strokeWidth="1.5" />
    </svg>
  )
}
