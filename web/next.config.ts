import type { NextConfig } from "next"

const config: NextConfig = {
  devIndicators: false,
  distDir: process.env.VERCEL !== "1" && process.env.HR_LINE_TUNNEL_ORIGIN?.trim()
    ? process.env.HR_LINE_PILOT === "1" ? ".next-pilot" : ".next-tunnel"
    : ".next",
  // 自動排班 loads its solver, WebAssembly included, in a thread of its own, which the build cannot see.
  serverExternalPackages: ["highs"],
  outputFileTracingIncludes: { "/api/roster/auto": ["./node_modules/highs/package.json", "./node_modules/highs/build/*"] },
  // 「班表簽核」became 「主管簽核」 at /approvals; old bookmarks and links keep working, query string included.
  redirects: async () => [{ source: "/roster/approvals", destination: "/approvals", permanent: true }],
}

export default config
