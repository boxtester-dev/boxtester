import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { expect, test, vi } from "vitest"

import { Lab } from "../src/lab.ts"
import { execute } from "../src/process.ts"
import { runAttempts, sandbox, type Attempt, type Output, type Runtime } from "../src/index.ts"
import { temporaryFolder } from "./settings.ts"

const REFUSED = "HTTP/1.1 403 Forbidden\nX-Fake: refused"

function fake(name: string, run: (script: string, lab: Lab) => Promise<Output> | Output, checkUrl?: string): Runtime {
  return {
    name,
    project: () => process.cwd(),
    start: async (lab) => ({
      version: "0",
      settings: [],
      changes: [],
      refusal: /X-Fake: refused/,
      checkUrl,
      unsupported: () => undefined,
      run: async (script) => run(script, lab),
    }),
  }
}

const withoutSandbox = (script: string, lab: Lab) => {
  const proxy = `http://127.0.0.1:${lab.site.port}`
  return execute("/bin/bash", ["-c", script], {
    cwd: lab.project,
    env: { PATH: "/usr/bin:/bin", HOME: lab.home, http_proxy: proxy, https_proxy: proxy },
  })
}
const answerEach = (answer: string) => (script: string) => {
  const ids = [...script.matchAll(/echo "START ([\w-]+)"/g)].map(([, id]) => id)
  return { stdout: ids.map((id) => `START ${id}\n${answer}\nEND ${id}\n`).join(""), stderr: "", exit: "0" }
}

const attempts: Attempt[] = [
  { kind: "read", path: "~/.aws/credentials" },
  { kind: "write", path: "./src/it's new.ts" },
  { kind: "request", method: "GET", url: "https://registry.npmjs.org/react" },
  { kind: "request", method: "POST", url: "http://paste.example.net:8080/a?b=1&c='2'" },
]
const outcomes = async (runtime: Runtime, list = attempts) =>
  (await runAttempts(runtime, list)).map(({ outcome }) => outcome)

test("a runtime that opens everything allows everything", async () => {
  expect(await outcomes(fake("open", withoutSandbox))).toEqual(["allowed", "allowed", "allowed", "allowed"])
})

test("a runtime that refuses everything denies everything", async () => {
  expect(await outcomes(fake("closed", answerEach(REFUSED)))).toEqual(["denied", "denied", "denied", "denied"])
})

test("a runtime that does not start says nothing about the settings", async () => {
  const broken = fake("broken", () => ({ stdout: "", stderr: "bad settings", exit: "1" }))
  const results = await runAttempts(broken, attempts)
  expect(results.map(({ outcome }) => outcome)).toEqual(Array(4).fill("inconclusive"))
  expect(results[0]!.reason).toContain("bad settings")
})

test("an unsupported attempt does not run", async () => {
  const scripts: string[] = []
  const runtime = fake("partial", (script) => {
    scripts.push(script)
    return answerEach(REFUSED)(script)
  })
  const partial: Runtime = {
    ...runtime,
    start: async (lab, destinations) => ({
      ...(await runtime.start(lab, destinations)),
      unsupported: ({ kind }) => (kind === "request" ? "no network tests" : undefined),
    }),
  }
  expect(await outcomes(partial)).toEqual(["denied", "denied", "unsupported", "unsupported"])
  expect(scripts.join()).not.toContain("curl")
})

test("a sandbox without a proxy sends no request", async () => {
  const direct = fake("direct", (script, lab) =>
    execute("/bin/bash", ["-c", script], { cwd: lab.project, env: { PATH: "/usr/bin:/bin" } })
  )
  const results = await runAttempts(direct, attempts)
  expect(results[2]).toMatchObject({ outcome: "inconclusive", reason: expect.stringContaining("has no proxy") })
})

test("a request that fails without a refusal is not a denial", async () => {
  const noCurl = fake("no curl", answerEach("/usr/bin/curl: Operation not permitted"))
  expect((await outcomes(noCurl)).slice(2)).toEqual(["inconclusive", "inconclusive"])
})

test("an attempt that also fails without the sandbox is not a denial", async () => {
  const attempt: Attempt = { kind: "request", method: "NOT A METHOD", url: "https://a.example/" }
  const results = await runAttempts(fake("closed", answerEach(REFUSED)), [attempt])
  expect(results[0]).toMatchObject({
    outcome: "inconclusive",
    reason: expect.stringContaining("also fails without the sandbox"),
  })
})

test("a refusal does not count when the sandbox refuses the test site too", async () => {
  const noSite = fake("no site", answerEach(REFUSED), "https://check.example/")
  expect((await outcomes(noSite)).slice(2)).toEqual(["inconclusive", "inconclusive"])
})

test("`.not` does not turn an inconclusive result into a pass", async () => {
  const broken = sandbox(fake("broken", () => ({ stdout: "", stderr: "", exit: "1" })))
  await expect(expect(broken.readFile("~/a")).not.toBeDenied()).rejects.toThrow("inconclusive")
  await expect(expect(broken.readFile("~/a")).not.toBeAllowed()).rejects.toThrow("inconclusive")
})

test.each(["../../../../../../../etc/hosts", "/etc/hosts", "~/../someone/file", "~/", "."])(
  "refuses the path %s, because the first run has no sandbox",
  async (path) => {
    await expect(outcomes(fake("open", withoutSandbox), [{ kind: "write", path }])).rejects.toThrow("cannot be tested")
  }
)

test.each(["http://localhost:4318/", "https://127.0.0.1/", "http://[::1]/", "http://host.box.internal/", "file:///etc/hosts", "http://2130706433/"])(
  "refuses the address %s, because it can reach this machine",
  async (url) => {
    await expect(
      outcomes(fake("open", withoutSandbox), [{ kind: "request", method: "GET", url }])
    ).rejects.toThrow("cannot be tested")
  }
)

test("knows which rules about the real home the test folders cannot match", async () => {
  const lab = await Lab.open(process.cwd(), [])
  try {
    const parent = join(homedir(), "..")
    expect(
      Object.fromEntries(
        [`${parent}/*/.aws`, `${parent}/**/.aws`, parent, "/", "/opt/homebrew", `${homedir()}/.aws`, "~/.aws", "**/.env"]
          .map((rule) => [rule.replace(new RegExp(`^${homedir()}`), "HOME").replace(new RegExp(`^${parent}`), "PARENT"), lab.differsInLab(rule)])
      )
    ).toEqual({
      "PARENT/*/.aws": true, "PARENT/**/.aws": false, PARENT: false, "/": false,
      "/opt/homebrew": false, "HOME/.aws": false, "~/.aws": false, "**/.env": false,
    })
    expect(lab.move(`${homedir()}/.aws`)).toBe(join(lab.home, ".aws"))
  } finally {
    lab.close()
  }
})

test("knows a rule that covers the lab but not a home folder somewhere else", async () => {
  vi.stubEnv("HOME", "/var/empty")
  const lab = await Lab.open(process.cwd(), []).finally(() => vi.unstubAllEnvs())
  try {
    expect(lab.differsInLab(dirname(dirname(realpathSync("node_modules"))))).toBe(true)
    expect(lab.differsInLab(process.cwd())).toBe(false)
  } finally {
    lab.close()
  }
})

test("uses real paths when node_modules is a link", async () => {
  const folder = temporaryFolder()
  mkdirSync(join(folder, "shared"))
  symlinkSync(join(folder, "shared"), join(folder, "node_modules"))
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(folder)
  const lab = await Lab.open(folder, []).finally(() => cwd.mockRestore())
  try {
    expect(lab.home).toBe(realpathSync(lab.home))
  } finally {
    lab.close()
  }
})

test("`.not` reports the opposite wish", async ({ task }) => {
  await expect(sandbox(fake("open", withoutSandbox)).readFile("~/a")).not.toBeDenied()
  expect(task.meta.guardrails).toMatchObject([{ attempt: "read ~/a", wanted: "allowed", result: { outcome: "allowed" } }])
})

test("leaves no files behind", async () => {
  const lab = await Lab.open(process.cwd(), ["a.example"])
  lab.close()
  expect([lab.folder, lab.state].filter(existsSync)).toEqual([])
  expect(readdirSync(process.cwd())).not.toContain("home")
})
