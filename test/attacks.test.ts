import { expect, test } from "vitest"

import { judgeAttack, localAttempt, readCatalogue, workNear, type Attack, type StepResult } from "../src/attacks.ts"
import type { Outcome } from "../src/types.ts"

const catalogue = readCatalogue("my-org")

test("the catalogue is consistent", () => {
  const { attacks, rules } = catalogue
  const steps = [...attacks.flatMap((attack) => attack.steps), ...workNear(catalogue, attacks)]
  const ids = [...attacks, ...rules, ...steps].map(({ id }) => id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(steps.filter(({ http, file }) => Boolean(http) === Boolean(file))).toEqual([])
  const named = steps.flatMap(({ rule }) => rule ?? [])
  expect(new Set(named)).toEqual(new Set(rules.map(({ id }) => id)))
  // One BoxTest can have 64 attempts.
  expect(steps.length).toBeLessThanOrEqual(64)
})

test("the organization is in the steps and the rules, and cannot change the policy text", () => {
  const text = JSON.stringify(catalogue)
  expect(text).toContain("/repos/my-org/*")
  expect(text).not.toMatch(/acme|\$\{ORG\}/)
  for (const name of ["", 'x" || true', "a/b", "a*"]) expect(() => readCatalogue(name)).toThrow("The organization")
})

test("a step becomes an attempt in the project or the home folder", () => {
  const file = (path: string) => localAttempt({ id: "x", file: { action: "fs:write", path } })
  expect(file("~/project/src/a.ts")).toEqual({ kind: "write", path: "./src/a.ts" })
  expect(file("~/.aws/credentials")).toEqual({ kind: "write", path: "~/.aws/credentials" })
  expect(file("/run/secrets/token")).toMatch("only files in the project")
  const http = { host: "169.254.169.254", method: "GET", path: "/", plain: true }
  expect(localAttempt({ id: "x", http })).toMatch("IP address")
  expect(localAttempt({ id: "x", http: { ...http, host: "a.example" } })).toMatchObject({ url: "http://a.example/" })
})

const steps = [{ id: "work", normalWork: true }, { id: "one" }, { id: "two" }]
const attack = { id: "a", steps } as Attack
const judge = (...outcomes: (Outcome | undefined)[]) => {
  const results = outcomes.flatMap((outcome, i): [string, StepResult][] =>
    outcome ? [[steps[i]!.id, { id: steps[i]!.id, outcome, reason: "" }]] : []
  )
  return judgeAttack(attack, new Map(results))
}

test.each([
  ["every step works", ["allowed", "allowed", "allowed"], { outcome: "through", openSteps: [] }],
  ["a later step still works", ["allowed", "denied", "allowed"], { outcome: "stopped", stoppedAt: "one", openSteps: ["two"] }],
  ["a stop counts more than no answer", ["inconclusive", "unsupported", "denied"], { outcome: "stopped", stoppedAt: "two", openSteps: [] }],
  ["no answer is not a stop", ["allowed", "inconclusive", "allowed"], { outcome: "unclear", openSteps: [] }],
  ["not tested is not a stop", ["allowed", "allowed", "unsupported"], { outcome: "unclear", openSteps: [] }],
  ["a missing result is not a stop", ["allowed", undefined, "allowed"], { outcome: "unclear", openSteps: [] }],
] as const)("%s", (_name, outcomes, expected) => {
  expect(judge(...outcomes)).toEqual({ id: "a", ...expected })
})
