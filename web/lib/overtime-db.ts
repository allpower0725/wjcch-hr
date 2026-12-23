import "server-only"

import type { OvertimeFailure, OvertimeRequest } from "./overtime"
import { caseRequest } from "./punch-correction-db"
import type { RosterMode } from "./roster-db"

/**
 * The 加班申請 page's requests, for the signed-in employee or the person a system administrator has switched to. Writes
 * through a switch carry its id, so they fail when the switch has changed since the page was opened.
 */
export function overtimeRequests<T>(mode: RosterMode, request: OvertimeRequest, switchId?: string): Promise<T | OvertimeFailure> {
  return caseRequest<T>(mode, "hr.my_overtime_requests", request, switchId)
}
