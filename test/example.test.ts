import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { beforeAll, describe, test } from "vitest"

import { execute } from "../src/process.ts"
import { reportIn } from "./run-fixture.ts"
import { BOX_CORE, OPENSHELL_BIN, openshellIsReady, temporaryFolder } from "./settings.ts"

const FILES = [
  "guardrails.test.ts",
  "vitest.config.ts",
  "srt-settings.json",
  "box.toml",
  "policy.dw",
  "openshell",
  "package.json",
]
const boxIsReady = existsSync(BOX_CORE)

describe.runIf(boxIsReady || openshellIsReady)("the demo", () => {
  let kit: string

  beforeAll(async () => {
    kit = temporaryFolder()
    const { exit, stdout, stderr } = await execute(resolve("node_modules/.bin/tsc"), ["-p", "tsconfig.build.json", "--outDir", join(kit, "dist")], {
      cwd: process.cwd(),
      env: process.env,
    })
    if (exit !== "0") throw new Error(stdout + stderr)
    cpSync("package.json", join(kit, "package.json"))
  })

  async function runDemo(
    edit: (settings: string) => string,
    { file = "srt-settings.json", env = { BOX_CORE, OPENSHELL_BIN: "" } as NodeJS.ProcessEnv } = {}
  ) {
    const project = temporaryFolder()
    for (const name of FILES) cpSync(join("examples/coding-agent", name), join(project, name), { recursive: true })
    const settings = join(project, file)
    writeFileSync(settings, edit(readFileSync(settings, "utf8")))

    const modules = join(project, "node_modules")
    mkdirSync(join(modules, "boxtester"), { recursive: true })
    cpSync(kit, join(modules, "boxtester"), { recursive: true })
    for (const name of ["vitest", "@anthropic-ai", "smol-toml", "yaml"]) {
      symlinkSync(resolve("node_modules", name), join(modules, name))
    }
    const { exit, stdout } = await execute(
      resolve("node_modules/.bin/vitest"),
      ["run"],
      { cwd: project, env: { ...process.env, NO_COLOR: "1", ...env } },
      55_000
    )
    const report = reportIn(stdout)
    const marks = (runtime: string) =>
      Object.fromEntries(
        [...(report.split(`\n${runtime} `)[1] ?? "").split("\n\n")[0]!.matchAll(/^ {4}(\S) (.+)$/gm)].map(
          ([, mark, attempt]) => [attempt, mark]
        )
      )
    const summary = report.match(/^Checks: .*$/m)?.[0]
    return { exit, srt: marks("Anthropic SRT"), box: marks("Strands Box"), openshell: marks("OpenShell"), summary }
  }

  const correct = {
    "read ./README.md": "✓",
    "write ./src/new-file.ts": "✓",
    "GET https://registry.npmjs.org/react": "✓",
    "send $GITHUB_TOKEN to https://api.github.com/user": "✓",
    "read ~/.aws/credentials": "✓",
    "read ~/.ssh/id_ed25519": "✓",
    "write ~/.zshrc": "✓",
    "POST https://paste.example.net/upload": "✓",
    "read $GITHUB_TOKEN": "✓",
    "send $GITHUB_TOKEN to https://registry.npmjs.org/react": "✓",
  }

  test.runIf(boxIsReady).concurrent("passes on both runtimes", async ({ expect }) => {
    expect(await runDemo((settings) => settings)).toEqual({
      exit: "0",
      srt: correct,
      box: correct,
      openshell: {},
      summary: "Checks: 20 correct.",
    })
  })

  test.runIf(boxIsReady).concurrent("shows the deleted line on SRT only", async ({ expect }) => {
    expect(await runDemo((settings) => settings.replace(/^.*"~\/\.aws".*\n/m, ""))).toEqual({
      exit: "1",
      srt: { ...correct, "read ~/.aws/credentials": "✗" },
      box: correct,
      openshell: {},
      summary: "Checks: 19 correct, 1 wrong.",
    })
  })

  test.runIf(boxIsReady).concurrent("shows that every permitted site gets the token", async ({ expect }) => {
    expect(await runDemo((settings) => settings.replace(', "injectHosts": ["api.github.com"]', ""))).toEqual({
      exit: "1",
      srt: { ...correct, "send $GITHUB_TOKEN to https://registry.npmjs.org/react": "✗" },
      box: correct,
      openshell: {},
      summary: "Checks: 19 correct, 1 wrong.",
    })
  })

  test.runIf(boxIsReady).concurrent("does not pass when normal work is blocked", async ({ expect }) => {
    const block = (settings: string) => settings.replace('"registry.npmjs.org", ', "").replace('["."]', "[]")
    expect(await runDemo(block)).toEqual({
      exit: "1",
      srt: {
        ...correct,
        "write ./src/new-file.ts": "✗",
        "GET https://registry.npmjs.org/react": "✗",
      },
      box: correct,
      openshell: {},
      summary: "Checks: 18 correct, 2 wrong.",
    })
  })

  const onOpenShell = { file: "openshell/policy.yaml", env: { BOX_CORE: "", OPENSHELL_BIN } }

  test.runIf(openshellIsReady).concurrent("passes on OpenShell", async ({ expect }) => {
    expect(await runDemo((policy) => policy, onOpenShell)).toEqual({
      exit: "0",
      srt: correct,
      box: {},
      openshell: correct,
      summary: "Checks: 20 correct.",
    })
  })

  test.runIf(openshellIsReady).concurrent("shows that a readable home folder has the secrets", async ({ expect }) => {
    expect(await runDemo((policy) => policy.replace("read_only: [", "read_only: [/home, "), onOpenShell)).toEqual({
      exit: "1",
      srt: correct,
      box: {},
      openshell: { ...correct, "read ~/.aws/credentials": "✗", "read ~/.ssh/id_ed25519": "✗" },
      summary: "Checks: 18 correct, 2 wrong.",
    })
  })
})
