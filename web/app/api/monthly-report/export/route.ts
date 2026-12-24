import { NextRequest, NextResponse } from "next/server"
import { lineTestMode } from "../../../../lib/line-test-db"
import { buildReportExport, parseReportQuery } from "../../../../lib/monthly-report"
import { readShiftReport } from "../../../../lib/monthly-report-db"
import { reportExportFile } from "../../../../lib/monthly-report-xlsx"
import { isRosterMode } from "../../../../lib/roster-db"
import { taipeiDate } from "../../../../lib/roster-draft"

const headers = { "Cache-Control": "no-store" }

// 月報與月結: people who may open the page download the month and unit it shows as an Excel file.
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404, headers })
  const query = parseReportQuery(Object.fromEntries(request.nextUrl.searchParams), taipeiDate())
  if (!query) return NextResponse.json({ error: "查詢的月份有誤。" }, { status: 400, headers })

  const report = await readShiftReport(mode, query.month, query.unit)
  if ("error" in report) return NextResponse.json({ error: report.error }, { status: report.status, headers })
  if (!report.groups.length) return NextResponse.json({ error: "這個月沒有已生效的班表可以匯出。" }, { status: 409, headers })

  try {
    const content = buildReportExport(report)
    const file = await reportExportFile(content)
    return new NextResponse(new Uint8Array(file), {
      headers: {
        ...headers,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${content.asciiName}"; filename*=UTF-8''${encodeURIComponent(content.fileName)}`,
      },
    })
  } catch {
    return NextResponse.json({ error: "暫時無法產生班別統計檔案，請稍後再試。" }, { status: 503, headers })
  }
}
