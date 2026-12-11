import { NextRequest, NextResponse } from "next/server"
import { lineTestMode } from "../../../../lib/line-test-db"
import { buildOrgExport } from "../../../../lib/org-chart"
import { readOrgChart } from "../../../../lib/org-chart-db"
import { orgExportFile } from "../../../../lib/org-chart-xlsx"
import { isRosterMode } from "../../../../lib/roster-db"

const headers = { "Cache-Control": "no-store" }

// 組織架構輸出: people allowed by 功能使用授權 download the whole chart, with every extension, as an Excel file.
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404, headers })

  const chart = await readOrgChart(mode)
  if ("error" in chart) return NextResponse.json({ error: chart.error }, { status: chart.status, headers })
  if (!chart.canExport) return NextResponse.json({ error: "您沒有組織架構輸出的使用權限。" }, { status: 403, headers })

  try {
    const sheet = buildOrgExport(chart, new Date())
    const file = await orgExportFile(sheet)
    return new NextResponse(new Uint8Array(file), {
      headers: {
        ...headers,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${sheet.asciiName}"; filename*=UTF-8''${encodeURIComponent(sheet.fileName)}`,
      },
    })
  } catch {
    return NextResponse.json({ error: "暫時無法產生組織架構檔案，請稍後再試。" }, { status: 503, headers })
  }
}
