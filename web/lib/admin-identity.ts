export type SwitchPerson = {
  employeeId: number
  employeeNo: string
  name: string
  department: string
  jobTitle: string | null
  canReview: boolean
}

export type IdentitySwitch = { switchId: string; person: SwitchPerson; expiresAt: string }
export type IdentitySwitchView = IdentitySwitch | { error: string; status: number }
export const rosterIdentityHeader = "x-hr-roster-identity"
