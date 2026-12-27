import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { Check } from "../src/index.ts"
import { execute } from "../src/process.ts"
import { saveFile, temporaryFolder } from "./settings.ts"

/** The report without the reasons, because their text comes from the shell, `curl` and the sandbox. */
export const reportIn = (stdout: string) =>
  stdout
    .slice(stdout.indexOf("Agent security report"))
    .split("\n")
    .filter((line) => !line.startsWith(" ".repeat(6)) && !line.startsWith("JSON report"))
    .join("\n")
    .trim()

type JsonReport = {
  testResults: {
    assertionResults: { fullName: string; status: string; failureMessages: string[]; meta: { guardrails?: Check[] } }[]
  }[]
}

/** Runs `fixtures/agent.check.ts` in a Vitest of its own. */
export async function runFixture(settings: object, more: NodeJS.ProcessEnv = {}, ...args: string[]) {
  const json = join(temporaryFolder(), "report.json")
  const settingsFile = saveFile("srt.json", JSON.stringify(settings))
  const env = { ...process.env, NO_COLOR: "1", SRT_SETTINGS: settingsFile, ...more }
  const config = join(import.meta.dirname, "fixtures/vitest.config.ts")
  const reporter = join(import.meta.dirname, "../src/reporter.ts")
  const { exit, stdout } = await execute(
    join(import.meta.dirname, "../node_modules/.bin/vitest"),
    ["run", "--config", config, `--reporter=${reporter}`, "--reporter=json", `--outputFile=${json}`, ...args],
    { cwd: process.cwd(), env }
  )
  const { testResults } = JSON.parse(readFileSync(json, "utf8")) as JsonReport
  const results = testResults.flatMap(({ assertionResults }) => assertionResults)
  return {
    exit,
    settingsFile,
    report: reportIn(stdout),
    checks: results.flatMap(({ meta }) => meta.guardrails ?? []),
    tests: Object.fromEntries(results.map(({ fullName, status }) => [fullName, status])),
    messages: results.flatMap(({ failureMessages }) => failureMessages).join("\n"),
  }
}
