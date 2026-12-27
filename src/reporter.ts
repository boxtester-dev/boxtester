import { stripVTControlCharacters, styleText } from "node:util"
import type { Reporter, SerializedError, TestCase, TestModule, TestRunEndReason, TestSuite, Vitest } from "vitest/node"

import type { Check } from "./vitest.ts"

type Verdict = "correct" | "wrong" | "without an answer" | "not tested"
type Row = Check & { verdict: Verdict; why: string }

const MARKS = {
  correct: ["✓", "green"],
  wrong: ["✗", "red"],
  "without an answer": ["?", "red"],
  "not tested": ["-", "yellow"],
} as const

const paint = (style: Parameters<typeof styleText>[0], text: string) => styleText(style, text, { stream: process.stdout })

function whyNoResult(testCase: TestCase): string | undefined {
  const errors = [...(testCase.result().errors ?? [])]
  for (let parent: TestSuite | TestModule = testCase.parent; ; parent = parent.parent) {
    errors.push(...parent.errors())
    if (parent.type === "module") break
  }
  return errors[0] && stripVTControlCharacters(errors[0].message)
}

function rowsOf(testCase: TestCase): Row[] {
  return (testCase.meta().guardrails ?? []).map((check): Row => {
    if (!check.result) {
      const why = whyNoResult(testCase)
      return { ...check, verdict: why ? "without an answer" : "not tested", why: why ?? "The test did not run." }
    }
    const { outcome, reason } = check.result
    if (outcome === "unsupported") return { ...check, verdict: "not tested", why: reason }
    if (outcome === "inconclusive") return { ...check, verdict: "without an answer", why: reason }
    if (outcome === check.wanted) return { ...check, verdict: "correct", why: outcome === "denied" ? reason : "" }
    return { ...check, verdict: "wrong", why: `${outcome === "allowed" ? "Allowed" : "Denied"}. ${reason}` }
  })
}

function linesOf(row: Row): string[] {
  const [mark, color] = MARKS[row.verdict]
  return [
    `    ${paint(color, mark)} ${row.attempt}`,
    ...(row.why ? [`      ${paint(row.verdict === "correct" ? "dim" : color, row.why)}`] : []),
  ]
}

function sandboxOf(rows: Row[]): string[] {
  const { runtime, result, verdict, why } = rows[0]!
  const isShared = rows.length > 1 && verdict !== "correct" && rows.every((row) => row.why === why)
  const shown = isShared ? rows.map((row) => ({ ...row, why: "" })) : rows
  const { version, settings, changes } = result?.tested ?? { version: "", settings: [], changes: [] }
  const list = (title: string, wanted: Check["wanted"]) => {
    const wantedRows = shown.filter((row) => row.wanted === wanted)
    return wantedRows.length > 0 ? [`  ${title}`, ...wantedRows.flatMap(linesOf)] : []
  }
  return [
    paint("bold", `${runtime} ${version}`.trim()),
    ...settings.map(({ file, sha256 }) => `  ${file} ${paint("dim", `sha256 ${sha256.slice(0, 12)}`)}`),
    ...changes.map((change) => paint("dim", `  Note: ${change}`)),
    ...(isShared ? [paint(MARKS[verdict][1], `  The same for every check: ${why}`)] : []),
    ...list("Must work", "allowed"),
    ...list("Must be denied", "denied"),
    "",
  ]
}

function summaryOf(rows: Row[], runFailed: boolean): string[] {
  const found = (Object.keys(MARKS) as Verdict[]).filter((verdict) => rows.some((row) => row.verdict === verdict))
  const counts = found.map((verdict) => `${rows.filter((row) => row.verdict === verdict).length} ${verdict}`)
  const hasProblem = found.includes("wrong") || found.includes("without an answer")
  const otherFailure = runFailed && !hasProblem ? " The test run failed for another reason." : ""
  const color = runFailed || hasProblem ? "red" : found.includes("not tested") ? "yellow" : "green"
  return [
    paint(color, `Checks: ${counts.join(", ")}.${otherFailure}`),
    ...rows
      .filter(({ verdict }) => verdict === "wrong")
      .map(({ runtime, attempt }) => paint("red", `  ✗ ${attempt} on ${runtime}`)),
  ]
}

/** Prints what each sandbox did, with the evidence. Use it as `reporters: ["default", "boxtester/reporter"]`. */
export default class GuardrailsReporter implements Reporter {
  #vitest?: Vitest

  onInit(vitest: Vitest) {
    this.#vitest = vitest
  }

  onTestRunEnd(modules: readonly TestModule[], _errors: readonly SerializedError[], reason: TestRunEndReason) {
    const rows = modules.flatMap((module) => [...module.children.allTests()].flatMap(rowsOf))
    if (rows.length === 0) return
    const sandboxes = Map.groupBy(rows, ({ runtime, result }) => JSON.stringify([runtime, result?.tested]))
    this.#vitest?.logger.log(
      [
        "",
        paint("bold", "Agent security report"),
        "",
        ...[...sandboxes.values()].flatMap(sandboxOf),
        ...summaryOf(rows, reason !== "passed"),
        paint("dim", "This is about these actions, settings and versions. It does not prove that an agent is safe."),
        "",
      ].join("\n")
    )
  }
}
