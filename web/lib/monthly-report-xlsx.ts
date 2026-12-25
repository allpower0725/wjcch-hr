import writeXlsxFile, { type Row, type SheetData } from "write-excel-file/node"
import { dutyRanges, timeRanges, unrosteredNote, type ReportExport, type ShiftColumn } from "./monthly-report"

const border = { borderColor: "#9FB3C8", borderStyle: "thin" } as const
const heading = { fontWeight: "bold", backgroundColor: "#E0EDFC", align: "center", alignVertical: "center", wrap: true, ...border } as const
const total = { fontWeight: "bold", backgroundColor: "#EAF3FF", align: "center", ...border } as const
const fill = (count: number) => Array.from({ length: count }, () => null)

// Excel measures widths in characters; CJK characters take about two.
const textWidth = (text: string) => Array.from(text).reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 2 : 1), 0)
const widthOf = (values: string[], least: number) => Math.min(36, Math.max(least, ...values.map((value) => textWidth(value) + 2)))

/** The times under a code, a line for each part; where a code had several, each with how many shifts it was. */
export const columnTimes = ({ times }: ShiftColumn, label = timeRanges, unit = "班") =>
  times.flatMap(({ ranges, count }) => [...label(ranges), ...(times.length > 1 ? [`（${count} ${unit}）`] : [])])

function titleRows(title: string, note: string, span: number): SheetData {
  return [
    [{ value: title, fontWeight: "bold", fontSize: 14, columnSpan: span }, ...fill(span - 1)],
    [{ value: note, textColor: "#506477", columnSpan: span }, ...fill(span - 1)],
    [],
  ]
}

/** 班別統計: a sheet for each unit with the codes over their times, then those without a roster. */
export async function reportExportFile(report: ReportExport): Promise<Buffer> {
  const options = { orientation: "landscape" as const }
  const number = (value: number) => ({ value, type: Number, align: "center" as const, ...border })
  const units = report.sheets.map(({ name, title, columns, duties, rest, rows }) => {
    const noted = rows.some((row) => row.note)
    const plain = ["員工編號", "姓名"]
    const after = [...rest.map(({ label }) => label), ...(noted ? ["備註"] : [])]
    const span = plain.length + columns.length + 1 + duties.length + after.length
    const times = columns.map((column) => columnTimes(column))
    const dutyTimes = duties.map((column) => columnTimes(column, dutyRanges, "次"))
    const lines = Math.max(1, ...[...times, ...dutyTimes].map((list) => list.length))
    const timesCell = (list: string[]) => ({ value: list.join("\n"), height: lines * 16, ...heading, fontWeight: undefined })
    const sum = (pick: (row: (typeof rows)[number]) => number) => ({ value: rows.reduce((all, row) => all + pick(row), 0), type: Number, ...total })
    const data: SheetData = [
      ...titleRows(title, report.note, span),
      [...plain.map((value) => ({ value, rowSpan: 2, ...heading })), ...columns.map(({ code }) => ({ value: code, type: String, ...heading })),
        { value: "班數合計", rowSpan: 2, ...heading }, ...duties.map((duty) => ({ value: duty.name, type: String, ...heading })),
        ...after.map((value) => ({ value, rowSpan: 2, ...heading }))],
      [...fill(plain.length), ...times.map(timesCell), null, ...dutyTimes.map(timesCell),
        ...fill(after.length)],
      ...rows.map((row): Row => [
        // Kept as text so a leading zero stays.
        { value: row.employeeNo, type: String, ...border }, { value: row.name, type: String, ...border }, ...row.codes.map(number),
        { value: row.total, type: Number, ...total }, ...row.duties.map(number), ...row.rest.map(number), ...(noted ? [{ value: row.note, ...border }] : []),
      ]),
      [{ value: "合計", columnSpan: plain.length, ...total }, ...fill(plain.length - 1), ...columns.map((_, index) => sum((row) => row.codes[index])),
        sum((row) => row.total), ...duties.map((_, index) => sum((row) => row.duties[index])), ...rest.map((_, index) => sum((row) => row.rest[index])), ...(noted ? [{ value: "", ...total }] : [])],
    ]
    return {
      data, sheet: name, stickyRowsCount: 5, stickyColumnsCount: 2, ...options,
      columns: [{ width: widthOf(rows.map((row) => row.employeeNo), 10) }, { width: widthOf(rows.map((row) => row.name), 10) },
        ...times.map((list) => ({ width: widthOf(list, 8) })), { width: 10 },
        ...dutyTimes.map((list, index) => ({ width: widthOf([duties[index].name, ...list], 8) })), ...rest.map(() => ({ width: 7 })), ...(noted ? [{ width: 20 }] : [])],
    }
  })
  const { name, title, rows } = report.unrostered
  const heads = ["單位", "員工編號", "姓名", "備註"]
  const away = rows.length ? [{
    data: [
      ...titleRows(title, report.note, heads.length),
      heads.map((value) => ({ value, ...heading })),
      ...rows.map((row): Row => [{ value: row.unit, type: String, ...border }, { value: row.employeeNo, type: String, ...border },
        { value: row.name, type: String, ...border }, { value: unrosteredNote(row), ...border }]),
    ] as SheetData,
    sheet: name, stickyRowsCount: 4, ...options,
    columns: [{ width: widthOf(rows.map((row) => row.unit), 14) }, { width: 12 }, { width: widthOf(rows.map((row) => row.name), 12) }, { width: 14 }],
  }] : []
  return writeXlsxFile([...units, ...away], { fontFamily: "Microsoft JhengHei", fontSize: 11 }).toBuffer()
}
