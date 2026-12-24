import { createRequire } from "node:module"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { brokenRules, type AutoFilled, type AutoInput } from "./auto-roster"
import { autoModel, autoPreferences, type AutoPreferences } from "./auto-roster-model"

/** Seconds a month may take; the best plan found by then is used. */
export const autoRosterSeconds = 10
/** How far from the best possible a plan may be to stop looking: a small share, or less than one single day of work costs. */
const closeEnough = { mip_rel_gap: 0.03, mip_abs_gap: 5 }

type Answer = { status: string; chosen: string[] | null }

// The calculation keeps its thread busy for seconds, so it gets one of its own and other requests go on meanwhile.
const work = `
const { parentPort, workerData } = require("node:worker_threads")
require(workerData.solver)().then((solver) => {
  const found = solver.solve(workerData.text, workerData.options)
  const columns = Object.entries(found.Columns ?? {})
  const planned = Number.isFinite(found.ObjectiveValue) && columns.length > 0 && columns.every(([, column]) => Number.isFinite(column.Primal))
  parentPort.postMessage({ status: String(found.Status),
    chosen: planned ? columns.filter(([, column]) => column.Primal > 0.5).map(([name]) => name) : null })
})
`

function solve(text: string, seconds: number) {
  return new Promise<Answer>((resolve, reject) => {
    const worker = new Worker(work, { eval: true, workerData: {
      text, solver: createRequire(join(process.cwd(), "package.json")).resolve("highs"),
      options: { output_flag: false, time_limit: seconds, ...closeEnough },
    } })
    // The solver looks at the clock between steps only; one that runs far past its time is stopped.
    const timer = setTimeout(() => finish(() => resolve({ status: "Stopped", chosen: null })), seconds * 2000)
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      void worker.terminate()
      settle()
    }
    worker.once("message", (answer: Answer) => finish(() => resolve(answer)))
    worker.once("error", (error) => finish(() => reject(error)))
    worker.once("exit", () => finish(() => reject(new Error("The solver ended without an answer"))))
  })
}

/** The month filled in, or no plan when none was found that keeps the unit's rules. */
export async function fillRoster(input: AutoInput, preferences: AutoPreferences = autoPreferences, seconds = autoRosterSeconds):
  Promise<{ filled: AutoFilled[] | null; status: string; milliseconds: number }> {
  const started = performance.now()
  const model = autoModel(input, preferences)
  const answer = model.text ? await solve(model.text, seconds) : { status: "Nothing to choose", chosen: [] }
  const chosen = new Set(answer.chosen)
  const filled = answer.chosen && model.read((name) => chosen.has(name) ? 1 : 0)
  const broken = filled ? brokenRules(input, filled) : []
  if (broken.length) console.error("Auto roster broke its rules", broken.length, [...new Set(broken.map((text) => text.split(" ").at(-1)))])
  return { filled: broken.length ? null : filled, status: broken.length ? "Broken rules" : answer.status, milliseconds: Math.round(performance.now() - started) }
}
