// 發信紀錄's pictures, drawn like the calendar's in the site's blues with one warm accent. Both are decoration, hidden
// from assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

/** An open envelope with a letter rising out of it and a sent check: the summary's corner picture. */
export function EmailLogArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-email-art>
      <circle cx="84" cy="62" r="54" fill={pale} />
      <rect x="52" y="22" width="60" height="52" rx="6" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M62 36h40M62 46h30M62 56h36" stroke={mist} strokeWidth="4" strokeLinecap="round" />
      <path d="M36 56l46 30 46-30v40a8 8 0 0 1-8 8H44a8 8 0 0 1-8-8z" fill={mist} stroke={blue} strokeWidth="2.5"
        strokeLinejoin="round" />
      <path d="M36 102l34-26M128 102l-34-26" stroke={blue} strokeWidth="2.5" strokeLinecap="round" />
      <path d="M36 56l46 30 46-30" fill="none" stroke={blue} strokeWidth="2.5" strokeLinejoin="round" />
      <g data-art-float>
        <circle cx="128" cy="34" r="13" fill={blue} stroke="#fff" strokeWidth="3" />
        <path d="M122 34l4.5 4.5 7.5-8.5" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <path data-art-float d="M24 30l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill={blush} stroke={warm} strokeWidth="1.5"
        strokeLinejoin="round" />
      <path data-art-float d="M138 86c8-4 16 0 18 8-8 4-16 0-18-8z" fill={mist} />
      <circle data-art-float cx="22" cy="78" r="4" fill={warm} />
      <path d="M70 18l12-8 12 8" fill="none" stroke={ink} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Nothing sent yet: a closed envelope resting on its shadow. */
export function EmptyMailArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false">
      <ellipse cx="60" cy="76" rx="44" ry="5" fill={pale} />
      <rect x="28" y="24" width="64" height="44" rx="7" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M30 27l30 22 30-22" fill="none" stroke={blue} strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M98 22c6-2 12 2 12 8-6 2-12-2-12-8z" fill={blush} stroke={warm} strokeWidth="1.5" />
      <path d="M12 52c4-4 10-4 12 2-4 4-10 3-12-2z" fill={mist} />
    </svg>
  )
}
