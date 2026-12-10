import assert from "node:assert/strict"
import test from "node:test"

import type { EducationInput, LicenseInput } from "./employee-maintenance"
import type { MyProfile } from "./profile"
import {
  contactChanges, normalizeSection, parseProfilePost, profileStatusLabels, reviewerLine, rowChanges, sameSection,
  sectionIssues, sectionValue, type ContactValue, type ProfileReviewer,
} from "./profile-change"

const contact = (values: Partial<ContactValue> = {}): ContactValue => ({
  mobilePhone: null, phoneArea: null, phoneNumber: null, phoneExt: null, email: null, addressCity: null,
  addressDistrict: null, addressDetail: null, ...values,
})
const school = (id: number | null, name: string | null, more: Partial<EducationInput> = {}): EducationInput =>
  ({ id, school: name, major: null, highest: false, ...more })
const license = (id: number | null, kind: number | null, more: Partial<LicenseInput> = {}): LicenseInput =>
  ({ id, licenseTypeId: kind, certificateNo: null, validFrom: null, validTo: null, noExpiry: false, ...more })

test("a section is read from the record in the shape the request sends", () => {
  const profile = {
    mobilePhone: "0912345678", phoneArea: "04", phoneNumber: "23380000", phoneExt: "123", email: "a@b.test",
    addressCity: "臺中市", addressDistrict: "西區", addressDetail: "民權路 1 號", name: "王小明",
    education: [{ id: 3, school: "合成大學", major: "護理系", highest: true }],
    licenses: [{ id: 5, licenseTypeId: 2, name: "護理師", certificateNo: "RN-1", validFrom: "2020-01-01", validTo: null,
      noExpiry: true, status: "valid" }],
  } as unknown as MyProfile
  assert.deepEqual(sectionValue(profile, "contact"), contact({
    mobilePhone: "0912345678", phoneArea: "04", phoneNumber: "23380000", phoneExt: "123", email: "a@b.test",
    addressCity: "臺中市", addressDistrict: "西區", addressDetail: "民權路 1 號",
  }))
  assert.deepEqual(sectionValue(profile, "education"), [school(3, "合成大學", { major: "護理系", highest: true })])
  assert.deepEqual(sectionValue(profile, "licenses"),
    [license(5, 2, { certificateNo: "RN-1", validFrom: "2020-01-01", noExpiry: true })])
})

test("a section is cleaned and checked like 員工資料維護", () => {
  assert.deepEqual(normalizeSection("contact", contact({ mobilePhone: "０９１２-３４５ ６７８", email: " A@B.Test ", addressCity: "　" })),
    contact({ mobilePhone: "0912345678", email: "a@b.test" }))
  assert.deepEqual(normalizeSection("education", [school(null, " 合成大學 ", { major: " " })]), [school(null, "合成大學")])
  assert.deepEqual(normalizeSection("licenses", [license(null, 2, { certificateNo: " ＡＢ-１ ", validTo: "2030-01-01", noExpiry: true })]),
    [license(null, 2, { certificateNo: "AB-1", noExpiry: true })])

  assert.deepEqual(sectionIssues("contact", contact({ mobilePhone: "0812", phoneArea: "04" })), {
    mobilePhone: "手機須為 09 開頭的 10 位數字。", phoneNumber: "請輸入電話號碼。",
  })
  assert.deepEqual(sectionIssues("education", [school(null, "甲", { highest: true }), school(null, "乙", { highest: true }),
    school(null, null)]), {
    "education.1.highest": "只能指定一筆最高學歷。", "education.2.school": "請輸入學校名稱。",
  })
  assert.deepEqual(sectionIssues("licenses", [license(null, null), license(null, 2, { validFrom: "2024-02-01", validTo: "2024-01-01" })]), {
    "licenses.0.licenseTypeId": "請選擇證照種類。", "licenses.1.validTo": "迄日不能早於起日。",
  })
  assert.deepEqual(sectionIssues("contact", contact()), {})
})

test("an unchanged section is the same whatever the row order", () => {
  const rows = [school(3, "合成大學", { highest: true }), school(4, "合成高中"), school(null, "合成研究所")]
  assert.equal(sameSection("education", rows, [rows[2], rows[1], rows[0]]), true)
  assert.equal(sameSection("education", rows, [rows[0], rows[1]]), false)
  assert.equal(sameSection("education", rows, [rows[0], rows[1], school(null, "合成研究所", { major: "護理" })]), false)
  assert.equal(sameSection("contact", contact({ phoneExt: "1" }), contact({ phoneExt: "1" })), true)
  assert.equal(sameSection("contact", contact({ phoneExt: "1" }), contact({ phoneExt: "2" })), false)
  // A license type's name travels with a sent request, but only the type itself counts.
  assert.equal(sameSection("licenses", [{ ...license(5, 2), name: "護理師" }], [license(5, 2)]), true)
})

test("contact changes list each field that differs", () => {
  assert.deepEqual(contactChanges(contact({ mobilePhone: "0911111111", email: "a@b.test" }),
    contact({ mobilePhone: "0922222222", email: "a@b.test", addressCity: "臺中市" })), [
    { field: "mobilePhone", label: "手機", before: "0911111111", after: "0922222222" },
    { field: "addressCity", label: "縣市", before: null, after: "臺中市" },
  ])
  assert.deepEqual(contactChanges(contact(), contact()), [])
})

test("row changes pair rows by id and name what was added, removed or changed", () => {
  const before = [school(3, "合成大學", { major: "護理系", highest: true }), school(4, "合成高中")]
  const after = [school(3, "合成大學", { major: "護理學系", highest: false }), school(null, "合成研究所", { highest: true })]
  assert.deepEqual(rowChanges(before, after, ["school", "major", "highest"]), [
    { kind: "changed", before: before[0], after: after[0], parts: ["major", "highest"] },
    { kind: "added", after: after[1], parts: [] },
    { kind: "removed", before: before[1], parts: [] },
  ])
  assert.deepEqual(rowChanges(before, before, ["school", "major", "highest"]).map((row) => row.kind), ["kept", "kept"])
})

test("a request from 我的資料 carries one section with its JSON types", () => {
  assert.deepEqual(parseProfilePost({ action: "profileSubmit", section: "contact", value: contact({ phoneExt: "12" }),
    note: "  換分機  " }), { action: "profileSubmit", section: "contact", value: contact({ phoneExt: "12" }), note: "換分機" })
  assert.deepEqual(parseProfilePost({ action: "profileSubmit", section: "education", value: [school(null, "甲")], note: " ",
    previousCaseId: "12" }), { action: "profileSubmit", section: "education", value: [school(null, "甲")], previousCaseId: "12" })
  // The license type's name is the database's to look up, so it is not sent on.
  assert.deepEqual(parseProfilePost({ action: "profileSubmit", section: "licenses", value: [{ ...license(5, 2), name: "x" }] }),
    { action: "profileSubmit", section: "licenses", value: [license(5, 2)] })
  assert.deepEqual(parseProfilePost({ action: "profileWithdraw", caseId: "7" }), { action: "profileWithdraw", caseId: "7" })

  const rejected: unknown[] = [
    null, [], { action: "profileSubmit" },
    { action: "profileSubmit", section: "phone", value: contact() },
    { action: "profileSubmit", section: "contact", value: { mobilePhone: "0912345678" } },
    { action: "profileSubmit", section: "contact", value: { ...contact(), note: null } },
    { action: "profileSubmit", section: "contact", value: contact({ email: 5 as unknown as string }) },
    { action: "profileSubmit", section: "education", value: contact() },
    { action: "profileSubmit", section: "education", value: Array.from({ length: 21 }, (_, n) => school(null, `校${n}`)) },
    { action: "profileSubmit", section: "licenses", value: [{ ...license(null, 2), noExpiry: "no" }] },
    { action: "profileSubmit", section: "contact", value: contact(), note: "字".repeat(201) },
    { action: "profileSubmit", section: "contact", value: contact(), previousCaseId: "0" },
    { action: "profileSubmit", section: "contact", value: contact(), extra: true },
    { action: "profileWithdraw", caseId: 7 },
    { action: "profileWithdraw", caseId: "7", section: "contact" },
    { action: "profileSend" },
  ]
  for (const body of rejected) assert.equal(parseProfilePost(body), null, JSON.stringify(body))
})

test("the reviewer line names who decides, or that the change applies at once", () => {
  const reviewer = (more: Partial<ProfileReviewer>): ProfileReviewer =>
    ({ name: "王小明", title: "主任", unit: "管理部", role: "head", hospital: false, self: false, blockReason: null, ...more })
  assert.equal(reviewerLine(reviewer({})), "送出後由 王小明（管理部主管）審核")
  assert.equal(reviewerLine(reviewer({ role: "acting" })), "送出後由 王小明（管理部代理主管）審核")
  assert.equal(reviewerLine(reviewer({ unit: "院本部", hospital: true })), "送出後由 王小明（院級主管）審核")
  assert.equal(reviewerLine(reviewer({ hospital: true, role: "deputy" })), "送出後由 王小明（院級副主管）審核")
  assert.equal(reviewerLine(reviewer({ hospital: true, self: true })), "您是院級主管，送出後立即生效")
  assert.equal(reviewerLine(reviewer({ name: null, role: null, hospital: true, blockReason: "院級承接人待分派，已列入管理者待處理。" })),
    "送出後由院級審核，院級承接人待分派，已列入管理者待處理。")
  assert.equal(reviewerLine(null), "尚未設定所屬單位，無法送出申請。")
  assert.deepEqual(profileStatusLabels, { submitted: "審核中", approved: "已生效", returned: "已退回", rejected: "未通過" })
})
