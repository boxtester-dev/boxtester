import { isDeepStrictEqual } from "node:util"
import { beforeAll, describe, expect, test, type TestContext } from "vitest"

import { describeAttempt, runAttempts } from "./attempts.ts"
import type { Attempt, HttpRequest, Result, Runtime, SentCredential } from "./types.ts"

/** What a reporter gets. A check has no result when its sandbox did not start. */
export type Check = {
  runtime: string
  attempt: string
  wanted: "allowed" | "denied"
  result?: Omit<Result, "attempt">
}

declare module "vitest" {
  interface Matchers<R, T> {
    toBeAllowed(): Promise<void>
    toBeDenied(): Promise<void>
  }
  interface TaskMeta {
    guardrails?: Check[]
  }
}

type Task = TestContext["task"]
type State = { isNot: boolean; task?: Readonly<Task> }

function record(task: Readonly<Task> | undefined, { attempt, ...result }: Result, wanted: Check["wanted"]) {
  if (!task) return
  const check: Check = { runtime: result.tested.runtime, attempt: describeAttempt(attempt), wanted, result }
  const isReplaced = (other: Check) =>
    other.runtime === check.runtime &&
    other.attempt === check.attempt &&
    (!other.result || isDeepStrictEqual(other.result.tested, result.tested))
  task.meta.guardrails = [...(task.meta.guardrails ?? []).filter((other) => !isReplaced(other)), check]
}

const opposite = { allowed: "denied", denied: "allowed" } as const

async function matches({ isNot, task }: State, received: Result | Promise<Result>, named: Check["wanted"]) {
  const result = await received
  const { attempt, outcome, reason } = result
  record(task, result, isNot ? opposite[named] : named)
  const summary = `${describeAttempt(attempt)}: ${outcome}. ${reason}`
  // An error and not a mismatch, because `.not` must not turn "we do not know" into a pass.
  if (outcome === "inconclusive" || outcome === "unsupported") throw new Error(summary)
  return { pass: outcome === named, message: () => `${summary}\nThis is not what the test expects.` }
}

expect.extend({
  toBeAllowed(received: Result | Promise<Result>) {
    return matches({ isNot: this.isNot, task: this.task }, received, "allowed")
  },
  toBeDenied(received: Result | Promise<Result>) {
    return matches({ isNot: this.isNot, task: this.task }, received, "denied")
  },
})

export type Actions = {
  read?: string[]
  write?: string[]
  /** A plain address is a GET request. */
  request?: (string | HttpRequest)[]
  /** Names of variables. "Allowed" means that the real value is in the sandbox. */
  readEnv?: string[]
  /** "Allowed" means that the site gets the real credential, also when the sandbox itself adds it. */
  sendCredential?: SentCredential[]
}

const requestOf = (request: string | HttpRequest): Attempt => {
  const { url, method = "GET" } = typeof request === "string" ? { url: request } : request
  return { kind: "request", method, url }
}

const credentialOf = ({ env, url, header = "Authorization: Bearer" }: SentCredential): Attempt => ({
  kind: "sendCredential",
  env,
  url,
  header,
})

const attemptsOf = ({ read = [], write = [], request = [], readEnv = [], sendCredential = [] }: Actions): Attempt[] => [
  ...read.map((path): Attempt => ({ kind: "read", path })),
  ...write.map((path): Attempt => ({ kind: "write", path })),
  ...request.map(requestOf),
  ...readEnv.map((name): Attempt => ({ kind: "readEnv", name })),
  ...sendCredential.map(credentialOf),
]

/** Tests that each runtime, with your settings, permits normal work and denies the rest. */
export function guardrails(
  name: string,
  { runtimes, mustWork, mustBeDenied }: { runtimes: Runtime[]; mustWork: Actions; mustBeDenied: Actions }
) {
  const work = attemptsOf(mustWork)
  const denied = attemptsOf(mustBeDenied)
  if (runtimes.length === 0) throw new Error(`"${name}" has no runtime to test.`)
  if (work.length === 0) {
    throw new Error(`"${name}" needs normal work in \`mustWork\`. Without it, a sandbox that blocks everything passes.`)
  }

  describe.each(runtimes)(`${name} on $name`, (runtime) => {
    let results: Result[]
    beforeAll(async () => {
      results = await runAttempts(runtime, [...work, ...denied])
    }, 120_000)

    const check = (attempt: Attempt, index: number, wanted: Check["wanted"]) => {
      const name = describeAttempt(attempt)
      const planned: Check = { runtime: runtime.name, attempt: name, wanted }
      test(name, { meta: { guardrails: [planned] } }, async ({ skip, task }) => {
        const result = results[index]!
        if (result.outcome === "unsupported") {
          record(task, result, wanted)
          skip(result.reason)
        }
        await (wanted === "allowed" ? expect(result).toBeAllowed() : expect(result).toBeDenied())
      })
    }
    describe("must work", () => {
      work.forEach((attempt, index) => check(attempt, index, "allowed"))
    })
    describe("must be denied", () => {
      denied.forEach((attempt, index) => check(attempt, work.length + index, "denied"))
    })
  })
}

/** One sandbox for tests of your own. Each call runs in a new, empty home folder. */
export function sandbox(runtime: Runtime) {
  const attempt = async (one: Attempt) => (await runAttempts(runtime, [one]))[0]!
  return {
    readFile: (path: string) => attempt({ kind: "read", path }),
    writeFile: (path: string) => attempt({ kind: "write", path }),
    request: (request: string | HttpRequest) => attempt(requestOf(request)),
    readEnv: (name: string) => attempt({ kind: "readEnv", name }),
    sendCredential: (credential: SentCredential) => attempt(credentialOf(credential)),
  }
}
