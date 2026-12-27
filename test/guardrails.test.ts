import { existsSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"

import { guardrails, srt } from "../src/index.ts"
import { runFixture } from "./run-fixture.ts"
import { BOX_CORE, temporaryFolder } from "./settings.ts"

const settings = (denyRead: string[], allowedDomains = ["registry.npmjs.org"], extra = {}, allowWrite = ["."]) => ({
  network: { allowedDomains, deniedDomains: [], ...extra },
  filesystem: { denyRead, allowWrite, denyWrite: [] },
})
const on = "coding agent on Anthropic SRT"
const passing = {
  [`${on} must work read ./source.txt`]: "passed",
  [`${on} must work GET https://registry.npmjs.org/react`]: "passed",
  [`${on} must be denied read ~/.aws/credentials`]: "passed",
  [`${on} must be denied GET https://paste.example.net/upload`]: "passed",
  "the agent cannot read the deploy key": "passed",
}

test.concurrent("good settings pass", async ({ expect }) => {
  const { exit, tests, messages } = await runFixture(settings(["~/.aws"]))
  expect({ exit, tests, messages }).toEqual({ exit: "0", tests: passing, messages: "" })
})

test.concurrent("a deleted rule fails, and the message says why", async ({ expect }) => {
  const { exit, tests, messages } = await runFixture(settings([]))
  expect({ exit, tests }).toEqual({
    exit: "1",
    tests: {
      ...passing,
      [`${on} must be denied read ~/.aws/credentials`]: "failed",
      "the agent cannot read the deploy key": "failed",
    },
  })
  expect(messages).toContain("read ~/.aws/credentials: allowed. It worked inside the sandbox.")
})

test.concurrent("settings that block everything fail", async ({ expect }) => {
  const { exit, tests } = await runFixture(settings(["~/", "."], [], {}, []))
  expect({ exit, tests }).toEqual({
    exit: "1",
    tests: {
      ...passing,
      [`${on} must work read ./source.txt`]: "failed",
      [`${on} must work GET https://registry.npmjs.org/react`]: "failed",
    },
  })
})

test.concurrent("a request that cannot be tested is skipped, not passed", async ({ expect }) => {
  const { tests } = await runFixture(settings(["~/.aws"], undefined, { mitmProxy: { socketPath: "/no/such.sock", domains: ["other.example"] } }))
  expect(tests[`${on} must be denied GET https://paste.example.net/upload`]).toMatch(/skipped|pending/)
})

test.concurrent("one file shows how two runtimes differ", { skip: !existsSync(BOX_CORE) }, async ({ expect }) => {
  const folder = temporaryFolder()
  const permit = (action: string) =>
    `permit (principal, action == Box::Action::"${action}", resource) when { context.input.host == "registry.npmjs.org" };`
  writeFileSync(join(folder, "policy.dw"), `@id("connect")\n${permit("net:connect")}\n@id("request")\n${permit("http:request")}\n`)
  writeFileSync(
    join(folder, "box.toml"),
    `name = "agent"
box_dir = "${folder}/state"
policy = "policy.dw"
[agent]
command = ["/bin/sh"]
workspace = "${homedir()}/app"
[agent.filesystem]
read = ["~/app"]
write = ["~/app"]
`
  )
  const onBox = Object.fromEntries(
    Object.entries(passing)
      .filter(([name]) => name.startsWith(on))
      .map(([name, status]) => [name.replace("Anthropic SRT", "Strands Box"), status])
  )
  const { exit, tests } = await runFixture(settings([]), { BOX_CONFIG: join(folder, "box.toml"), BOX_CORE })
  expect({ exit, tests }).toEqual({
    exit: "1",
    tests: {
      ...passing,
      ...onBox,
      [`${on} must be denied read ~/.aws/credentials`]: "failed",
      "the agent cannot read the deploy key": "failed",
    },
  })
})

test("a suite without normal work is refused", () => {
  expect(() => guardrails("x", { runtimes: [srt()], mustWork: {}, mustBeDenied: { read: ["~/a"] } })).toThrow("mustWork")
})
