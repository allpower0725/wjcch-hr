import "server-only"

import type { LeaveFailure, LeaveRequest } from "./leave-request"
import { caseRequest } from "./punch-correction-db"
import type { RosterMode } from "./roster-db"

/**
 * The 請假/調班 page's requests, for the signed-in employee or the person a system administrator has switched to. Writes
 * through a switch carry its id, so they fail when the switch has changed since the page was opened.
 */
export function leaveRequests<T>(mode: RosterMode, request: LeaveRequest, switchId?: string): Promise<T | LeaveFailure> {
  return caseRequest<T>(mode, "hr.my_leave_requests", request, switchId)
}
