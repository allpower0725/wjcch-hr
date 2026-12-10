// 我的資料's pictures, drawn like the calendar's in the site's blues with one warm accent. All of them are decoration,
// hidden from assistive technology.
const ink = "#2b598b"
const blue = "#386da7"
const sky = "#81a9dc"
const mist = "#b8d4f4"
const pale = "#eaf3ff"
const warm = "#e4b6a2"
const blush = "#f6ddd2"

/** A staff badge on its lanyard, checked, with a sparkle: the hero's corner picture. */
export function ProfileArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-profile-art>
      <circle cx="84" cy="62" r="54" fill={pale} />
      <path d="M70 6l14 26 14-26" fill="none" stroke={sky} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="38" y="36" width="92" height="64" rx="12" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M50 37.25h68a10.75 10.75 0 0 1 10.75 10.75v4H39.25v-4A10.75 10.75 0 0 1 50 37.25z" fill={mist} />
      <rect x="76" y="27" width="16" height="13" rx="4" fill={blue} />
      <circle cx="62" cy="74" r="13" fill={pale} stroke={sky} strokeWidth="2" />
      <circle cx="62" cy="70" r="5" fill={blue} />
      <path d="M53 83c2-5 5.5-7 9-7s7 2 9 7" fill={blue} />
      <path d="M84 68h32M84 78h22M84 88h27" stroke={mist} strokeWidth="4" strokeLinecap="round" />
      <g data-art-float>
        <circle cx="126" cy="96" r="12" fill={blue} stroke="#fff" strokeWidth="3" />
        <path d="M120.5 96l4 4 7-8" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <path data-art-float d="M140 18l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill={blush} stroke={warm} strokeWidth="1.5"
        strokeLinejoin="round" />
      <path data-art-float d="M18 80c8-4 16 0 18 8-8 4-16 0-18-8z" fill={mist} />
      <circle data-art-float cx="28" cy="42" r="4" fill={warm} />
    </svg>
  )
}

/** No education yet: a mortarboard over a small stack of books. */
export function EducationEmptyArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false">
      <ellipse cx="60" cy="76" rx="44" ry="5" fill={pale} />
      <rect x="30" y="58" width="60" height="12" rx="3" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <rect x="36" y="46" width="50" height="12" rx="3" fill={mist} stroke={sky} strokeWidth="2.5" />
      <path d="M44 28v8c4 4 28 4 32 0v-8" fill={ink} />
      <path d="M60 10l30 12-30 12-30-12z" fill={blue} stroke={ink} strokeWidth="2" strokeLinejoin="round" />
      <path d="M86 24v12" stroke={warm} strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="86" cy="38" r="3" fill={warm} />
      <path d="M100 50l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill={blush} stroke={warm} strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  )
}

/** No licenses yet: a blank certificate with a ribboned seal. */
export function LicenseEmptyArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false">
      <ellipse cx="60" cy="76" rx="44" ry="5" fill={pale} />
      <rect x="24" y="12" width="64" height="52" rx="7" fill="#fff" stroke={sky} strokeWidth="2.5" />
      <path d="M34 26h30M34 36h40M34 46h22" stroke={mist} strokeWidth="3" strokeLinecap="round" />
      <path d="M79 60l-5 15 6-2 3 5 4-14z" fill={blush} stroke={warm} strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M91 60l5 15-6-2-3 5-4-14z" fill={blush} stroke={warm} strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="85" cy="55" r="11" fill={blue} stroke="#fff" strokeWidth="3" />
      <path d="M85 49l1.9 3.9 4.3.6-3.1 3 .7 4.3-3.8-2-3.8 2 .7-4.3-3.1-3 4.3-.6z" fill="#fff" />
    </svg>
  )
}
