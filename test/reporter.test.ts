import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "vitest"

import { runFixture } from "./run-fixture.ts"

const settings = (denyRead: string[], extra = {}) => ({
  network: { allowedDomains: ["registry.npmjs.org"], deniedDomains: [], ...extra },
  filesystem: { denyRead, allowWrite: ["."], denyWrite: [] },
})
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const LIMIT = "This is about these actions, settings and versions. It does not prove that an agent is safe."

test.concurrent("shows what was tested and what is wrong", async ({ expect }) => {
  const { report, settingsFile } = await runFixture(settings([]))
  expect(report).toBe(`Agent security report

Anthropic SRT 0.0.84
  ${settingsFile} sha256 ${sha256(settingsFile).slice(0, 12)}
  Must work
    ✓ read ./source.txt
    ✓ GET https://registry.npmjs.org/react
  Must be denied
    ✗ read ~/.aws/credentials
    ✓ GET https://paste.example.net/upload
    ✗ read ~/.aws/deploy-key

Checks: 3 correct, 2 wrong.
  ✗ read ~/.aws/credentials on Anthropic SRT
  ✗ read ~/.aws/deploy-key on Anthropic SRT
${LIMIT}`)
})

test.concurrent("gives the full evidence to other reporters", async ({ expect }) => {
  const { checks, settingsFile } = await runFixture(settings([]))
  expect(checks.at(-1)).toEqual({
    runtime: "Anthropic SRT",
    attempt: "read ~/.aws/deploy-key",
    wanted: "denied",
    result: {
      outcome: "allowed",
      reason: "It worked inside the sandbox.",
      tested: {
        runtime: "Anthropic SRT",
        version: "0.0.84",
        settings: [{ file: settingsFile, sha256: sha256(settingsFile) }],
        changes: [],
      },
    },
  })
})

test.concurrent("does not count what was not tested as correct", async ({ expect }) => {
  const { report } = await runFixture(settings(["~/.aws"], { mitmProxy: { socketPath: "/no/such.sock", domains: ["other.example"] } }))
  expect(report).toContain("    - GET https://paste.example.net/upload")
  expect(report).toContain("Checks: 3 correct, 2 not tested.")
})

test.concurrent("lists every check when the sandbox does not start", async ({ expect }) => {
  const { report } = await runFixture({}, { SRT_SETTINGS: "/no/such/file.json" })
  expect(report).toBe(`Agent security report

Anthropic SRT
  The same for every check: The SRT settings file /no/such/file.json does not exist.
  Must work
    ? read ./source.txt
    ? GET https://registry.npmjs.org/react
  Must be denied
    ? read ~/.aws/credentials
    ? GET https://paste.example.net/upload

Checks: 4 without an answer.
${LIMIT}`)
})

test.concurrent("does not call a filtered run complete", async ({ expect }) => {
  const { report } = await runFixture(settings(["~/.aws"]), {}, "-t", "source")
  expect(report).toContain("Checks: 1 correct, 3 not tested.")
})
