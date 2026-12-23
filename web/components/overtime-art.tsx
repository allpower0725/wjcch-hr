/** A window at night with a stopwatch in front of it, in the site's blues with the warm accent. */
export function OvertimeArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 160 120" aria-hidden="true" focusable="false" data-overtime-art>
      <circle cx="82" cy="60" r="54" fill="#eaf3ff" />
      <rect x="30" y="26" width="62" height="74" rx="8" fill="#2b598b" />
      <path d="M61 26v74M30 62h62" stroke="#81a9dc" strokeWidth="2.5" />
      <rect x="30" y="26" width="62" height="74" rx="8" fill="none" stroke="#81a9dc" strokeWidth="3" />
      <path d="M50 36a10 10 0 1 0 6 15 9 9 0 0 1-6-15z" fill="#f6ddd2" stroke="#e4b6a2" strokeWidth="1.5" />
      <g fill="#b8d4f4">
        <circle cx="74" cy="40" r="2" />
        <circle cx="82" cy="52" r="1.6" />
        <circle cx="42" cy="76" r="1.6" />
        <circle cx="78" cy="80" r="2" />
      </g>
      <path d="M22 104h118" stroke="#b8d4f4" strokeWidth="4" strokeLinecap="round" />
      <circle cx="112" cy="76" r="25" fill="#fff" stroke="#386da7" strokeWidth="3.5" />
      <path d="M106 45h12M112 45v6M130 55l5-5" stroke="#386da7" strokeWidth="3.5" strokeLinecap="round" />
      <path d="M112 76V60a16 16 0 0 1 14 24z" fill="#f6ddd2" stroke="#e4b6a2" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M112 76V60M112 76l13 8" stroke="#2b598b" strokeWidth="3" strokeLinecap="round" />
      <circle cx="112" cy="76" r="3" fill="#2b598b" />
    </svg>
  )
}
