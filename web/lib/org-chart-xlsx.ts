import writeXlsxFile, { type Row, type SheetData } from "write-excel-file/node"
import type { OrgExport } from "./org-chart"

const border = { borderColor: "#9FB3C8", borderStyle: "thin" } as const
const heading = { fontWeight: "bold", backgroundColor: "#E0EDFC", align: "center", ...border } as const
const shades = ["#D6E6F8", "#EAF3FF"] as const

// Excel measures widths in characters; CJK characters take about two.
const textWidth = (text: string) => Array.from(text).reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 2 : 1), 0)
const widthOf = (values: string[], least: number, most = 48) => Math.min(most, Math.max(least, ...values.map((value) => textWidth(value) + 2)))
const fill = (count: number) => Array.from({ length: count }, () => null)

function titleRows(sheet: OrgExport, span: number): SheetData {
  return [
    [{ value: sheet.title, fontWeight: "bold", fontSize: 14, columnSpan: span }, ...fill(span - 1)],
    [{ value: sheet.note, textColor: "#506477", columnSpan: span }, ...fill(span - 1)],
    [],
  ]
}

/** 組織架構 and 人員名冊 as two sheets; the units are indented by level and the first levels are shaded. */
export async function orgExportFile(sheet: OrgExport): Promise<Buffer> {
  const unitHeads = ["層級", "單位", "上層單位", "主管", "副主管", "代理主管", "直屬人數", "含下層人數"]
  const units: SheetData = [
    ...titleRows(sheet, unitHeads.length),
    unitHeads.map((value) => ({ value, ...heading })),
    ...sheet.unitRows.map((row): Row => {
      const shade = row.depth < shades.length ? { backgroundColor: shades[row.depth] } : {}
      const strong = row.depth < 2 ? { fontWeight: "bold" as const } : {}
      return [
        { value: row.level, align: "center", ...border, ...shade },
        { value: row.name, indent: row.depth, ...border, ...shade, ...strong },
        { value: row.parent, ...border, ...shade },
        { value: row.head, wrap: true, ...border, ...shade },
        { value: row.deputy, wrap: true, ...border, ...shade },
        { value: row.acting, wrap: true, ...border, ...shade },
        { value: row.direct, type: Number, align: "center", ...border, ...shade },
        { value: row.total, type: Number, align: "center", ...border, ...shade },
      ]
    }),
  ]

  const peopleHeads = ["單位", "姓名", "職稱", "職務", "院內分機", "主管身分", "人事狀態"]
  const people: SheetData = [
    ...titleRows(sheet, peopleHeads.length),
    peopleHeads.map((value) => ({ value, ...heading })),
    ...sheet.peopleRows.map((row): Row => [
      { value: row.unit, ...border },
      { value: row.name, ...border },
      { value: row.title, ...border },
      { value: row.duty, ...border },
      // Kept as text so a leading zero in an extension stays.
      { value: row.ext, type: String, align: "center", ...border },
      { value: row.roles, wrap: true, ...border },
      { value: row.status, align: "center", ...border, ...(row.status === "在職" ? {} : { textColor: "#8F3B26" }) },
    ]),
  ]

  const names = sheet.unitRows.map((row) => "　".repeat(row.depth) + row.name)
  return writeXlsxFile([
    {
      data: units,
      sheet: "組織架構",
      stickyRowsCount: 4,
      orientation: "landscape",
      columns: [
        { width: 7 }, { width: widthOf(names, 12) }, { width: widthOf(sheet.unitRows.map((row) => row.parent), 10) },
        { width: widthOf(sheet.unitRows.map((row) => row.head), 14, 36) },
        { width: widthOf(sheet.unitRows.map((row) => row.deputy), 10, 36) },
        { width: widthOf(sheet.unitRows.map((row) => row.acting), 10, 36) },
        { width: 10 }, { width: 12 },
      ],
    },
    {
      data: people,
      sheet: "人員名冊",
      stickyRowsCount: 4,
      orientation: "landscape",
      columns: [
        { width: widthOf(sheet.peopleRows.map((row) => row.unit), 14) },
        { width: widthOf(sheet.peopleRows.map((row) => row.name), 10) },
        { width: widthOf(sheet.peopleRows.map((row) => row.title), 8) },
        { width: widthOf(sheet.peopleRows.map((row) => row.duty), 10) },
        { width: 10 },
        { width: widthOf(sheet.peopleRows.map((row) => row.roles), 10, 36) },
        { width: 10 },
      ],
    },
  ], { fontFamily: "Microsoft JhengHei", fontSize: 11 }).toBuffer()
}
