import type { NextRequest } from "next/server"
import { saveCompOpening } from "../../../../lib/employee-maintenance-db"
import { saveOpening } from "../../../../lib/leave-opening-route"

export const POST = (request: NextRequest) => saveOpening(request, "補休", saveCompOpening)
