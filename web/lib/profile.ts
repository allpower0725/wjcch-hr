import { licenseStatusLabels, type Employment, type EmployeeLicense, type LicenseStatus, type ManagerRole } from "./employee-maintenance"
import type { ProfileChangeState } from "./profile-change"

/** 我的資料: the signed-in person's own record, as hr.my_profile trims it. The national ID comes masked. */
export type MyProfile = {
  employeeNo: string
  name: string
  gender: string | null
  birthDate: string | null
  nationalId: string | null
  unitPath: string | null
  jobTitle: string | null
  jobDuty: string | null
  employmentType: string | null
  employment: Employment
  hireDate: string | null
  mobilePhone: string | null
  phoneArea: string | null
  phoneNumber: string | null
  phoneExt: string | null
  email: string | null
  addressCity: string | null
  addressDistrict: string | null
  addressDetail: string | null
  avatarUrl: string | null
  managerRoles: { unitPath: string; role: ManagerRole; start: string | null; end: string | null }[]
  education: ProfileEducation[]
  licenses: EmployeeLicense[]
}

export type ProfileEducation = { id: number; school: string; major: string | null; highest: boolean }
/** The record with the state of its change requests, the license types to choose from and who would review. */
export type MyProfileView = { today: string; profile: MyProfile } & ProfileChangeState
export type MyProfileResult = MyProfileView | { status: number; error: string }

export type Tenure = { years: number; months: number }

/** Whole years and months from the hire date to today (both YYYY-MM-DD); unknown without a hire date or before it. */
export function tenure(hireDate: string | null, today: string): Tenure | undefined {
  if (!hireDate || hireDate > today) return
  const [fromYear, fromMonth, fromDay] = hireDate.split("-").map(Number)
  const [toYear, toMonth, toDay] = today.split("-").map(Number)
  const months = (toYear - fromYear) * 12 + toMonth - fromMonth - (toDay < fromDay ? 1 : 0)
  return { years: Math.floor(months / 12), months: months % 12 }
}

/** The number and unit pairs to show, without a zero side; empty for less than a month. */
export function tenureParts({ years, months }: Tenure): [number, string][] {
  const parts: [number, string][] = []
  if (years) parts.push([years, "年"])
  if (months) parts.push([months, "個月"])
  return parts
}

export function highestEducation(education: ProfileEducation[]) {
  return education.find((item) => item.highest)
}

const statusOrder: LicenseStatus[] = ["valid", "expired", "not_yet_valid", "validity_unknown"]

/** How many licenses have each status, valid first, leaving out the ones that do not occur. */
export function licenseBreakdown(licenses: Pick<EmployeeLicense, "status">[]) {
  const parts = statusOrder.flatMap((status) => {
    const count = licenses.filter((license) => license.status === status).length
    return count ? [`${licenseStatusLabels[status]} ${count}`] : []
  })
  return parts.length ? parts.join("・") : undefined
}

export function addressText(address: Pick<MyProfile, "addressCity" | "addressDistrict" | "addressDetail">) {
  return [address.addressCity, address.addressDistrict, address.addressDetail].filter(Boolean).join("") || undefined
}
