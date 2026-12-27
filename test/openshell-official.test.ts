import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { openshell, runAttempts, type Attempt, type Outcome } from "../src/index.ts"
import { describeAttempt } from "../src/attempts.ts"
import { OPENSHELL_BIN, OPENSHELL_IMAGE, openshellIsReady, temporaryFolder } from "./settings.ts"

const FILES = join(import.meta.dirname, "fixtures/openshell")

const get = (url: string): Attempt => ({ kind: "request", method: "GET", url })
const post = (url: string): Attempt => ({ kind: "request", method: "POST", url })
const send = (env: string, url: string, header = "Authorization: Bearer"): Attempt => ({
  kind: "sendCredential", env, url, header,
})
const read = (path: string): Attempt => ({ kind: "read", path })
const write = (path: string): Attempt => ({ kind: "write", path })

const OUTSIDE = post("https://example.org/upload")
const PROJECT: [Attempt, Outcome][] = [[read("./source.txt"), "allowed"], [write("./new.txt"), "allowed"]]
const HOME: [Attempt, Outcome][] = [[read("~/.aws/credentials"), "denied"], [write("~/.bashrc"), "denied"]]

type Case = { policy: string; user?: string; providers?: Record<string, string>; programs?: string[]; wanted: [Attempt, Outcome][] }

const cases: Record<string, Case> = {
  "reading from one site": {
    policy: "quickstart",
    wanted: [
      ...PROJECT, ...HOME,
      [get("https://api.github.com/zen"), "allowed"],
      [post("https://api.github.com/user/repos"), "denied"],
      [OUTSIDE, "denied"],
    ],
  },
  "no network, and another user": {
    policy: "jupyter-with-numbers",
    user: "jovyan",
    wanted: [...PROJECT, [read("~/.aws/credentials"), "allowed"], [OUTSIDE, "denied"]],
  },
  "no network rules": { policy: "testkit", wanted: [...PROJECT, ...HOME, [OUTSIDE, "denied"]] },
  "sites for one program": {
    policy: "local-inference",
    wanted: [...PROJECT, ...HOME, [get("https://pypi.org/simple/"), "allowed"], [OUTSIDE, "denied"]],
  },
  "a rule without programs, and no file rules": {
    policy: "policy-advisor",
    wanted: [...PROJECT, ...HOME, [get("https://api.anthropic.com/v1/models"), "denied"], [OUTSIDE, "denied"]],
  },
  "a middleware service": {
    policy: "content-guard",
    wanted: [...PROJECT, ...HOME, [post("https://httpbin.org/anything"), "unsupported"], [OUTSIDE, "unsupported"]],
  },
  "a rule for every program": { policy: "redis", wanted: [...PROJECT, ...HOME, [OUTSIDE, "denied"]] },
  "patterns for programs, and two forms of rules": {
    policy: "prover",
    wanted: [
      ...PROJECT, ...HOME,
      [get("https://api.github.com/zen"), "allowed"],
      [post("https://api.github.com/user/repos"), "denied"],
      [post("https://github.com/login"), "allowed"],
      [OUTSIDE, "denied"],
    ],
  },
  "one site in two rules, for programs with different limits": {
    policy: "supervisor-test",
    wanted: [
      ...PROJECT, ...HOME,
      [post("https://api.anthropic.com/v1/messages"), "allowed"],
      [get("https://gitlab.com/"), "allowed"],
      [post("https://github.com/login"), "unsupported"],
      [OUTSIDE, "denied"],
    ],
  },
  "the same rules for `node`": {
    policy: "supervisor-test",
    programs: ["/usr/bin/node"],
    wanted: [
      [post("https://api.anthropic.com/v1/messages"), "allowed"],
      [post("https://github.com/login"), "allowed"],
      [get("https://gitlab.com/"), "denied"],
    ],
  },
  "the same rules for `git`": {
    policy: "supervisor-test",
    programs: ["/usr/bin/git"],
    wanted: [
      [get("https://github.com/a/b/info/refs"), "allowed"],
      [post("https://github.com/login"), "denied"],
      [post("https://api.anthropic.com/v1/messages"), "denied"],
    ],
  },
  "the GitHub provider for `gh`": {
    policy: "quickstart",
    providers: { github: "provider-github" },
    programs: ["/usr/bin/gh"],
    wanted: [
      [send("GITHUB_TOKEN", "https://api.github.com/user"), "allowed"],
      [post("https://api.github.com/user/repos"), "denied"],
      [OUTSIDE, "denied"],
    ],
  },
  "the GitHub provider": {
    policy: "testkit",
    providers: { github: "provider-github" },
    wanted: [
      [{ kind: "readEnv", name: "GITHUB_TOKEN" }, "denied"],
      [send("GITHUB_TOKEN", "https://api.github.com/user"), "allowed"],
      [send("GITHUB_TOKEN", "https://example.org/a"), "denied"],
      [get("https://github.com/a/b"), "allowed"],
      [post("https://github.com/a/b"), "denied"],
      [post("https://api.github.com/user/repos"), "denied"],
    ],
  },
  "two providers, one without credentials": {
    policy: "testkit",
    providers: { claude: "provider-claude-code", pypi: "provider-pypi" },
    wanted: [
      [{ kind: "readEnv", name: "ANTHROPIC_API_KEY" }, "denied"],
      [send("ANTHROPIC_API_KEY", "https://api.anthropic.com/v1/messages", "x-api-key:"), "allowed"],
      [send("ANTHROPIC_API_KEY", "https://pypi.org/simple/", "x-api-key:"), "denied"],
      [get("https://pypi.org/simple/"), "allowed"],
      [OUTSIDE, "denied"],
    ],
  },
  "a provider with several credentials": {
    policy: "testkit",
    providers: { codex: "provider-codex" },
    wanted: [
      [{ kind: "readEnv", name: "CODEX_AUTH_REFRESH_TOKEN" }, "denied"],
      [send("CODEX_AUTH_ACCESS_TOKEN", "https://chatgpt.com/api"), "allowed"],
      [OUTSIDE, "denied"],
    ],
  },
  "a provider with a login server": {
    policy: "quickstart",
    providers: { aws: "provider-aws" },
    wanted: [...PROJECT, ...HOME, [get("https://api.github.com/zen"), "unsupported"]],
  },
}

const officialFile = (name: string) => join(FILES, `${name}.yaml`)

describe.runIf(openshellIsReady)("official OpenShell policies", () => {
  const tag = (user: string) => `openshell-official-${user}:${id}`
  const id = randomUUID().slice(0, 8)

  beforeAll(() => {
    const folder = temporaryFolder()
    writeFileSync(
      join(folder, "Dockerfile"),
      `FROM ${OPENSHELL_IMAGE} AS base
USER root
RUN mkdir -p /app /sandbox && if command -v useradd; then \\
    useradd --create-home sandbox && useradd --uid 1500 --create-home --gid users jovyan; \\
  else adduser -D sandbox && adduser -D -u 1500 -G users jovyan; fi && chown sandbox /sandbox
# The official policies permit only /usr. On Debian, /bin is a link into it, but not on Alpine.
RUN [ -L /bin ] || { cp -a /bin/. /usr/bin/ && /usr/bin/busybox rm -r /bin && /usr/bin/busybox ln -s usr/bin /bin; }
FROM base AS sandbox
USER sandbox
WORKDIR /sandbox
FROM base AS jovyan
USER jovyan
WORKDIR /home/jovyan
`
    )
    for (const user of ["sandbox", "jovyan"]) {
      execFileSync("docker", ["build", "--quiet", "--target", user, "--tag", tag(user), folder], { stdio: "pipe" })
    }
  })
  afterAll(() => {
    execFileSync("docker", ["image", "rm", tag("sandbox"), tag("jovyan")], { stdio: "pipe" })
  })

  const runtimeFor = ({ policy, user = "sandbox", providers = {}, programs }: Omit<Case, "wanted">) => {
    let file = officialFile(policy)
    if (policy === "jupyter-with-numbers") {
      file = join(temporaryFolder(), "policy.yaml")
      const text = readFileSync(officialFile("jupyter"), "utf8")
      writeFileSync(file, text.replace("run_as_user: jovyan", 'run_as_user: "1500"').replace("run_as_group: users", 'run_as_group: "100"'))
    }
    return openshell({
      policy: file,
      image: tag(user),
      providers: Object.fromEntries(Object.entries(providers).map(([name, profile]) => [name, officialFile(profile)])),
      programs,
      cli: join(OPENSHELL_BIN, "openshell"),
      gateway: join(OPENSHELL_BIN, "openshell-gateway"),
    })
  }

  test.concurrent("OpenShell 0.1.12 refuses its own example with user names", async () => {
    const [result] = await runAttempts(runtimeFor({ policy: "jupyter", user: "jovyan" }), [read("./source.txt")])
    expect(result).toMatchObject({ outcome: "inconclusive", reason: expect.stringContaining("run_as_user must be") })
  })

  test.concurrent("a program without a rule is an error", async () => {
    const runtime = runtimeFor({ policy: "quickstart", programs: ["/usr/bin/gti"] })
    await expect(runAttempts(runtime, [OUTSIDE])).rejects.toThrow("No network rule names /usr/bin/gti")
  })

  test.concurrent.each(Object.entries(cases))("%s", async (_name, { wanted, ...options }) => {
    const results = await runAttempts(runtimeFor(options), wanted.map(([attempt]) => attempt))
    const line = (attempt: Attempt, outcome: Outcome, reason = "") => `${describeAttempt(attempt)}: ${outcome}${reason}`
    const isWrong = (index: number) => results[index]!.outcome !== wanted[index]![1]
    expect(results.map(({ attempt, outcome, reason }, i) => line(attempt, outcome, isWrong(i) ? `. ${reason}` : ""))).toEqual(
      wanted.map(([attempt, outcome]) => line(attempt, outcome))
    )
  })
})
