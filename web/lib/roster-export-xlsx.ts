import writeXlsxFile, { type Row, type SheetData } from "write-excel-file/node"
import type { RosterExport } from "./roster-export"

const border = { borderColor: "#9FB3C8", borderStyle: "thin" } as const
const heading = { fontWeight: "bold", backgroundColor: "#E0EDFC", align: "center", ...border } as const

// Excel measures widths in characters; CJK characters take about two.
const textWidth = (text: string) => Array.from(text).reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 2 : 1), 0)

export async function rosterExportFile(roster: RosterExport): Promise<Buffer> {
  const span = Math.max(2 + roster.columns.length, 4)
  const fill = (count: number) => Array.from({ length: count }, () => null)
  const timesSpan = Math.max(span - 2, 2)

  const data: SheetData = [
    [{ value: roster.title, fontWeight: "bold", fontSize: 14, columnSpan: span }, ...fill(span - 1)],
    [{ value: roster.generatedAt, textColor: "#506477", columnSpan: span }, ...fill(span - 1)],
    [],
    [{ value: "日期", ...heading }, { value: "星期", ...heading },
      ...roster.columns.map((name) => ({ value: name, ...heading }))],
    ...roster.rows.map((row): Row => {
      const shade = row.weekend ? { backgroundColor: "#F2F4F7" } : {}
      return [
        { value: row.label, align: "center", ...border, ...shade },
        { value: row.weekday, align: "center", ...border, ...shade },
        ...row.cells.map((cell) => ({ value: cell ?? "", align: "center" as const, ...border, ...shade })),
      ]
    }),
    [],
    [{ value: "班別對照表", fontWeight: "bold", fontSize: 12 }],
    [{ value: "班別", ...heading, columnSpan: 2 }, null, { value: "時段", ...heading, columnSpan: timesSpan }, ...fill(timesSpan - 1)],
    ...(roster.legend.length ? roster.legend.map((item): Row => [
      { value: item.name, ...border, columnSpan: 2 }, null,
      { value: item.times, ...border, columnSpan: timesSpan }, ...fill(timesSpan - 1),
    ]) : [[{ value: "本月尚無已生效的班次", columnSpan: span }, ...fill(span - 1)] as Row]),
  ]

  const nameWidth = Math.max(6, ...roster.legend.map((item) => Math.ceil(textWidth(item.name) / 2) + 1))
  const columns = [
    { width: Math.max(7, nameWidth) }, { width: Math.max(6, nameWidth) },
    ...roster.columns.map((name) => ({ width: Math.max(10, textWidth(name) + 2) })),
  ]

  return writeXlsxFile(data, {
    sheet: roster.sheetName,
    columns,
    orientation: "landscape",
    stickyRowsCount: 4,
    stickyColumnsCount: 2,
  }, { fontFamily: "Microsoft JhengHei", fontSize: 11 }).toBuffer()
}
