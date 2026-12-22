// 單位出勤's pictures, drawn like the calendar's in the site's blues with one warm accent. Both are decoration, hidden
// from assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

/** Three colleagues in front of a wall clock: the summary's corner picture. */
export function UnitAttendanceArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-unit-art>
      <circle cx="82" cy="60" r="54" fill={pale} />
      <circle cx="82" cy="40" r="25" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M82 21v4M82 55v4M63 40h4M97 40h4" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <path d="M82 40V28M82 40l9 5" stroke={blue} strokeWidth="3" strokeLinecap="round" />
      <circle cx="82" cy="40" r="2.5" fill={ink} />
      <g strokeWidth="2.5" strokeLinejoin="round">
        <path d="M24 108c0-15 8-23 20-23s20 8 20 23z" fill={mist} stroke={sky} />
        <circle cx="44" cy="74" r="10" fill="#fff" stroke={sky} />
        <path d="M100 108c0-15 8-23 20-23s20 8 20 23z" fill={blush} stroke={warm} />
        <circle cx="120" cy="74" r="10" fill="#fff" stroke={warm} />
        <path d="M58 110c0-18 10-27 24-27s24 9 24 27z" fill={blue} stroke={ink} />
        <circle cx="82" cy="72" r="12" fill="#fff" stroke={blue} />
      </g>
      <path d="M74 99l6 5 10-10" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <path data-art-float d="M26 32l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill={blush} stroke={warm} strokeWidth="1.5"
        strokeLinejoin="round" />
      <path data-art-float d="M128 34c7-4 14 0 16 7-7 4-14 0-16-7z" fill={mist} />
      <circle data-art-float cx="140" cy="60" r="4" fill={warm} />
    </svg>
  )
}

/** No one needs a look: a clock with a tick, at ease. */
export function AllWellArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false">
      <ellipse cx="60" cy="77" rx="40" ry="4.5" fill={pale} />
      <circle cx="60" cy="40" r="30" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M60 15v4M60 61v4M35 40h4M81 40h4" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <path d="M47 41l9 9 18-20" fill="none" stroke={blue} strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M96 20c6-2 12 2 12 8-6 2-12-2-12-8z" fill={blush} stroke={warm} strokeWidth="1.5" />
      <path d="M12 54c4-4 10-4 12 2-4 4-10 3-12-2z" fill={mist} />
    </svg>
  )
}
