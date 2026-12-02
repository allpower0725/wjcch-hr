export function rosterDraftQuery(scope: string, unit: string, month: string) {
  return `
    WITH scope AS (${scope})
    SELECT draft.* FROM scope
    CROSS JOIN LATERAL hr.roster_workspace_draft(${unit}, ${month}, scope.people) AS draft
    WHERE scope."selectedUnitId" = ${unit}
  `
}
