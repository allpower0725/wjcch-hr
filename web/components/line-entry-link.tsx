"use client"

import { useSearchParams } from "next/navigation"
import type { ReactNode } from "react"
import { liffEntryPath } from "../lib/liff-entry"
import { PortalLink } from "./loading-state"

/** The sign-in button of a page: signing in comes back to it with the case or month its address asked for. */
export function LineEntryLink({ path, children }: { path: string; children: ReactNode }) {
  const query = useSearchParams().toString()
  return <PortalLink className="button primary" href={liffEntryPath(query ? `${path}?${query}` : path, true)}>{children}</PortalLink>
}
