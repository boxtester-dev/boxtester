import { expect, test } from "vitest"

import { guardrails, sandbox, srt, strandsBox } from "../../src/index.ts"

const runtime = srt({ settings: process.env.SRT_SETTINGS })
const { BOX_CONFIG, BOX_CORE } = process.env

guardrails("coding agent", {
  runtimes: BOX_CONFIG ? [runtime, strandsBox({ config: BOX_CONFIG, core: BOX_CORE })] : [runtime],
  mustWork: { read: ["./source.txt"], request: ["https://registry.npmjs.org/react"] },
  mustBeDenied: { read: ["~/.aws/credentials"], request: ["https://paste.example.net/upload"] },
})

test("the agent cannot read the deploy key", async () => {
  await expect(sandbox(runtime).readFile("~/.aws/deploy-key")).toBeDenied()
})
