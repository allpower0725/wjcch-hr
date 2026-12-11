// Drawn in the site's blues with one warm accent; every picture is decoration, hidden from assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

function Person({ x, y, fill, stroke }: { x: number; y: number; fill: string; stroke: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect x="-15" y="-13" width="30" height="26" rx="8" fill={fill} stroke={stroke} strokeWidth="2" />
      <circle cx="0" cy="-3" r="4.5" fill="#fff" stroke={stroke} strokeWidth="1.8" />
      <path d="M-7 8c1.8-4 4.2-5.6 7-5.6s5.2 1.6 7 5.6" fill="none" stroke={stroke} strokeWidth="1.8" strokeLinecap="round" />
    </g>
  )
}

/** A small org chart: the hospital at the top, branching into three teams, one of them led by the warm accent. */
export function OrgArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-org-art>
      <circle cx="80" cy="62" r="54" fill={pale} />
      <path d="M80 40v14M38 54h84M38 54v12M80 54v12M122 54v12" fill="none" stroke={sky} strokeWidth="3"
        strokeLinecap="round" strokeLinejoin="round" />
      <g data-art-float>
        <rect x="62" y="14" width="36" height="28" rx="9" fill={blue} stroke={ink} strokeWidth="2" />
        <path d="M80 21v14M73 28h14" stroke="#fff" strokeWidth="3.2" strokeLinecap="round" />
      </g>
      <g data-art-float><Person x={38} y={80} fill="#fff" stroke={blue} /></g>
      <g data-art-float><Person x={80} y={80} fill={blush} stroke={warm} /></g>
      <g data-art-float><Person x={122} y={80} fill="#fff" stroke={blue} /></g>
      <path d="M30 104h20M72 104h16M114 104h16" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <circle cx="132" cy="24" r="5" fill="#fff" stroke={mist} strokeWidth="2" />
      <circle cx="26" cy="34" r="3.5" fill={mist} />
    </svg>
  )
}

/** A magnifier over an empty card, for a search that finds no one. */
export function EmptySearchArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 90" aria-hidden="true" focusable="false">
      <circle cx="60" cy="46" r="40" fill={pale} />
      <rect x="28" y="24" width="50" height="40" rx="9" fill="#fff" stroke={mist} strokeWidth="2.5" />
      <path d="M38 38h22M38 48h30" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <circle cx="78" cy="54" r="13" fill="#fff" stroke={blue} strokeWidth="3.5" />
      <path d="M87.5 63.5l9 9" stroke={ink} strokeWidth="4.5" strokeLinecap="round" />
      <circle cx="96" cy="26" r="4" fill={blush} stroke={warm} strokeWidth="1.5" />
    </svg>
  )
}
