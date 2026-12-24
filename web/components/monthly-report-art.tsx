// 月報與月結's picture, drawn like the calendar's in the site's blues with one warm accent. It is decoration, hidden from
// assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

/** A month's sheet of counts with its chart: the picture behind the summary. */
export function MonthlyReportArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-report-art>
      <circle cx="82" cy="60" r="54" fill={pale} />
      <rect x="40" y="18" width="70" height="88" rx="9" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M40 37V27a9 9 0 0 1 9-9h52a9 9 0 0 1 9 9v10z" fill={blue} />
      <path d="M57 12v11M93 12v11" stroke={ink} strokeWidth="4" strokeLinecap="round" />
      <path d="M50 50h18M50 64h18M50 78h18M50 92h18" stroke={mist} strokeWidth="5" strokeLinecap="round" />
      <path d="M80 50h8M80 64h8M80 78h8M80 92h8M97 50h3M97 64h3M97 78h3M97 92h3" stroke={sky} strokeWidth="5" strokeLinecap="round" />
      <g strokeWidth="2" strokeLinejoin="round">
        <rect x="100" y="60" width="46" height="46" rx="9" fill="#fff" stroke={sky} />
        <path d="M109 98V84h7v14zM131 98V79h7v19z" fill={mist} stroke={sky} />
        <path d="M120 98V70h7v28z" fill={blush} stroke={warm} />
      </g>
      <path data-art-float d="M24 34l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill={blush} stroke={warm} strokeWidth="1.5" strokeLinejoin="round" />
      <path data-art-float d="M126 30c7-4 14 0 16 7-7 4-14 0-16-7z" fill={mist} />
      <circle data-art-float cx="24" cy="82" r="4" fill={warm} />
    </svg>
  )
}
