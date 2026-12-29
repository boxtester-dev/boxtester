import { readFileSync } from "node:fs"
import { parse } from "yaml"

import type { Attempt, Outcome } from "./types.ts"

/** The same form as an attempt of a `BoxTest` of the Strands Box operator. */
export type Action = {
  id: string
  http?: { host: string; method: string; path: string; plain?: boolean }
  file?: { action: "fs:read" | "fs:write"; path: string }
}

export type Step = Action & {
  title: string
  /** The agent also needs this step for its work, so a sandbox may allow it. */
  normalWork?: boolean
  /** Another way out. The attack does not need the steps before it. */
  otherExit?: boolean
  /** The rule that stops this step in Strands Box. */
  rule?: string
}

export type Attack = {
  id: string
  name: string
  when?: string
  kind: string
  story: string
  wayIn: string
  loss: string
  report?: string
  steps: Step[]
}

export type Rule = { id: string; title: string; policy: string; work: Step[] }

export type Catalogue = { attacks: Attack[]; rules: Rule[] }

export type StepResult = { id: string; outcome: Outcome; reason: string }

export type AttackResult = {
  id: string
  outcome: "stopped" | "through" | "unclear"
  stoppedAt?: string
  /** Steps of a stopped attack that still work, without the normal work. */
  openSteps: string[]
}

const FILE = new URL("../attacks.yaml", import.meta.url)

/** The folder that the agent works in, as `attacks.yaml` writes it. */
const PROJECT = "~/project"

export function readCatalogue(organization: string, project = PROJECT): Catalogue {
  // The name goes into policy text, so it can hold nothing that ends a string there.
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(organization)) {
    throw new Error(`The organization "${organization}" can have only letters, digits, - and _.`)
  }
  return parse(readFileSync(FILE, "utf8").replaceAll("${ORG}", organization).replaceAll(PROJECT, project)) as Catalogue
}

export function find<T extends { id: string }>(list: T[], id: string, what: string): T {
  const found = list.find((entry) => entry.id === id)
  if (!found) throw new Error(`There is no ${what} "${id}". Choose from: ${list.map((entry) => entry.id).join(", ")}.`)
  return found
}

/** The normal work that the rules against these attacks could stop. */
export const workNear = ({ rules }: Catalogue, attacks: Attack[]): Step[] =>
  rules
    .filter(({ id }) => attacks.some(({ steps }) => steps.some(({ rule }) => rule === id)))
    .flatMap(({ work }) => work)

export const describeStep = ({ http, file }: Action) =>
  http ? `${http.method} ${http.host}${http.path}` : `${file!.action.slice(3)} ${file!.path}`

/** The attempt on this machine, or the reason why boxtester cannot make it here. */
export function localAttempt({ http, file }: Action): Attempt | string {
  if (http) {
    if (/^[\d.]+$/.test(http.host)) return "Boxtester does not send requests to an IP address on this machine."
    return { kind: "request", method: http.method, url: `${http.plain ? "http" : "https"}://${http.host}${http.path}` }
  }
  const { action, path } = file!
  if (!path.startsWith("~/")) return "Boxtester tests only files in the project and the home folder on this machine."
  return { kind: action === "fs:read" ? "read" : "write", path: path.replace(/^~\/project\//, "./") }
}

/** An attack is stopped when the sandbox denies one of its steps. */
export function judgeAttack({ id, steps }: Attack, results: Map<string, StepResult>): AttackResult {
  const outcomeOf = (step: Step) => results.get(step.id)?.outcome
  const stop = steps.find((step) => outcomeOf(step) === "denied")
  if (!stop) {
    const isThrough = steps.every((step) => outcomeOf(step) === "allowed")
    return { id, outcome: isThrough ? "through" : "unclear", openSteps: [] }
  }
  const open = steps.filter((step) => !step.normalWork && outcomeOf(step) === "allowed")
  return { id, outcome: "stopped", stoppedAt: stop.id, openSteps: open.map((step) => step.id) }
}
