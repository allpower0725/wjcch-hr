import type { NextRequest } from "next/server"
import { saveAnnualOpening } from "../../../../lib/employee-maintenance-db"
import { saveOpening } from "../../../../lib/leave-opening-route"

export const POST = (request: NextRequest) => saveOpening(request, "特休", saveAnnualOpening)
