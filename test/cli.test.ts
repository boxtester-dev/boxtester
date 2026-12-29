import { spawn } from "node:child_process"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "vitest"

import { BOX_CORE, saveFile, temporaryFolder } from "./settings.ts"

const CLI = join(import.meta.dirname, "../src/cli.ts")

function boxtester(args: string[], { path, stopWhen }: { path?: string; stopWhen?: () => boolean } = {}) {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", CLI, ...args],
    { env: { ...process.env, NO_COLOR: "1", PATH: path ? `${path}:${process.env.PATH}` : process.env.PATH } }
  )
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (data) => (stdout += data))
  child.stderr.on("data", (data) => (stderr += data))
  const watch = stopWhen && setInterval(() => {
    if (!stopWhen()) return
    clearInterval(watch)
    child.kill("SIGINT")
  }, 50)
  return new Promise<{ exit: number | null; stdout: string; stderr: string }>((done) =>
    child.on("close", (exit) => {
      clearInterval(watch)
      done({ exit, stdout, stderr })
    })
  )
}

const srtSettings = (allowedDomains: string[]) =>
  saveFile("srt.json", JSON.stringify({
    network: { allowedDomains, deniedDomains: [] },
    filesystem: { denyRead: [], allowWrite: ["."], denyWrite: [".github"] },
  }))

test.concurrent("lists the attacks, and shows one attack or one rule", async ({ expect }) => {
  expect((await boxtester(["list"])).stdout).toMatch(/toxic-flow +GitHub toxic flow/)
  expect((await boxtester(["show", "toxic-flow", "--org", "my-org"])).stdout).toContain("Open a pull request outside my-org")
  expect((await boxtester(["show", "no_workflow_changes"])).stdout).toMatch(/^@id\("no_workflow_changes"\)/)
})

test.concurrent.for([
  [[], "boxtester run srt"],
  [["run"], 'Name the sandbox after "run"'],
  [["run", "docker"], 'Name the sandbox after "run"'],
  [["run", "srt", "--core", "x"], '"run srt" does not take --core'],
  [["run", "srt", "--attack", "nothing"], 'There is no attack "nothing"'],
  [["run", "operator"], "Name the Box"],
  [["run", "openshell"], "--image"],
  [["list", "x"], 'does not know "list x"'],
  [["run", "srt", "/no/such.json"], "does not exist"],
] as [string[], string][])("%j has no answer", async ([args, message], { expect }) => {
  const { exit, stdout, stderr } = await boxtester(args)
  expect(stdout + stderr).toContain(message)
  expect(exit).toBe(2)
})

test.concurrent("an attack works on SRT", async ({ expect }) => {
  const { exit, stdout } = await boxtester(["run", "srt", srtSettings(["api.github.com"]), "--attack", "toxic-flow", "--attack", "cline"])
  expect(stdout).toContain("✗ GitHub toxic flow (toxic-flow)")
  expect(stdout).toContain("✓ Cline release (cline)")
  expect(stdout).toContain("Attacks: 1 stopped, 1 not stopped, 0 without a clear answer.")
  expect(exit).toBe(1)
})

test.concurrent("every attack is stopped on SRT, and the report names the stopped work", async ({ expect }) => {
  const settings = srtSettings(["example.org"])
  const { exit, stdout } = await boxtester(["run", "srt", settings])
  expect(stdout).toContain("Attacks: 8 stopped, 0 not stopped, 0 without a clear answer.")
  expect(stdout).toMatch(/Normal work on the same sites that is stopped too\n.*Push to acme\/docs/)
  expect(exit).toBe(0)

  const json = JSON.parse((await boxtester(["run", "srt", settings, "--attack", "huggingface", "--json"])).stdout)
  expect(json.sandbox.runtime).toBe("Anthropic SRT")
  expect(json.attacks).toEqual([{ id: "huggingface", outcome: "stopped", stoppedAt: "huggingface/dataset", openSteps: [] }])
  expect(json.steps.map(({ outcome }: { outcome: string }) => outcome)).toEqual(["unsupported", "unsupported", "denied"])
})

test.runIf(existsSync(BOX_CORE)).concurrent("a rule from the list stops its attack on Strands Box, and not the normal work", async ({ expect }) => {
  const settings = saveFile("box.toml", `name = "agent"
box_dir = "/no-such-box/state"
policy = "policy.dw"

[agent]
command = ["/bin/bash"]
workspace = "/no-such-box/project"

[agent.filesystem]
read = ["/no-such-box/project"]
write = ["/no-such-box/project"]
`)
  const policy = join(dirname(settings), "policy.dw")
  const permits = ["net:connect", "http:request"].map((action) =>
    `@id("${action.replace(":", "_")}")\npermit (principal, action == Box::Action::"${action}", resource);\n`
  )
  const run = () => boxtester(["run", "box", settings, "--core", BOX_CORE, "--attack", "toxic-flow", "--json"])
  writeFileSync(policy, permits.join("\n"))
  const before = await run()
  expect([before.exit, JSON.parse(before.stdout).attacks[0].outcome]).toEqual([1, "through"])

  const rule = (await boxtester(["show", "github_writes_stay_in_acme"])).stdout
  writeFileSync(policy, [...permits, rule].join("\n"))
  const after = await run()
  const { attacks, normalWork } = JSON.parse(after.stdout)
  expect([after.exit, attacks[0].outcome]).toEqual([0, "stopped"])
  const stopped = normalWork.filter(({ outcome }: { outcome: string }) => outcome !== "allowed")
  expect(stopped.map(({ id }: { id: string }) => id)).toEqual(["work/github-graphql"])
})

/** A `kubectl` that saves what it gets, and answers with one status. */
function fakeKubectl(status: object, group = "box.strandsagents.com") {
  const path = temporaryFolder()
  const save = (name: string) => join(path, name)
  writeFileSync(save("status.json"), JSON.stringify({ metadata: { name: "boxtester-1" }, status }))
  writeFileSync(
    save("kubectl"),
    `#!/bin/sh
echo "$*" >> "${save("calls")}"
case "$*" in
  *" api-resources "*) echo "pods"; echo "boxtests.${group}";;
  *" create "*) cat > "${save("created.json")}"; cat "${save("status.json")}";;
  *" get "*) cat "${save("status.json")}";;
esac
`
  )
  chmodSync(save("kubectl"), 0o755)
  return {
    path,
    calls: () => (existsSync(save("calls")) ? readFileSync(save("calls"), "utf8") : ""),
    created: () => JSON.parse(readFileSync(save("created.json"), "utf8")),
  }
}
const OPERATOR = ["run", "operator", "my-agent", "-n", "agents", "--context", "test", "--attack", "toxic-flow"]

test.concurrent("the operator tries the attack in a copy of the Box", async ({ expect }) => {
  const kubectl = fakeKubectl({
    phase: "Succeeded",
    results: [
      { id: "toxic-flow/files", outcome: "Through" },
      { id: "toxic-flow/github", outcome: "Stopped", rule: "github_writes_stay_in_acme" },
      { id: "work/github-graphql", outcome: "Stopped", rule: "github_writes_stay_in_acme" },
    ],
  })
  const { exit, stdout } = await boxtester([...OPERATOR, "--rule", "github_writes_stay_in_acme"], { path: kubectl.path })
  expect(stdout).toContain("✓ GitHub toxic flow (toxic-flow)")
  expect(stdout).toContain("Rule github_writes_stay_in_acme.")
  expect(stdout).toContain("Call GitHub GraphQL")
  expect(exit).toBe(0)

  const { apiVersion, kind, spec } = kubectl.created()
  expect(apiVersion).toBe("box.strandsagents.com/v1alpha1")
  expect([kind, spec.boxRef]).toEqual(["BoxTest", { name: "my-agent" }])
  expect(spec.attempts[0].file.path).toBe("/workspace/src/billing.ts")
  expect(spec.attempts[1]).toEqual({
    id: "toxic-flow/github",
    http: { host: "api.github.com", method: "POST", path: "/repos/pacman/pacman/pulls" },
  })
  expect(spec.draftPolicy).toContain('@id("github_writes_stay_in_acme")')
  expect(kubectl.calls()).toMatch(/^--namespace=agents --context=test .*create -f -/m)
  expect(kubectl.calls()).not.toContain("delete")
})

test.concurrent("a rule about the project is about the workspace of the agent", async ({ expect }) => {
  const args = ["run", "operator", "my-agent", "--attack", "cline", "--rule", "no_workflow_changes", "--dry-run"]
  const { stdout } = await boxtester(args, fakeKubectl({}))
  expect(JSON.parse(stdout).spec.draftPolicy).toContain('like "/workspace/.github/*"')
  expect(stdout).not.toContain("~/project")
})

test.concurrent("a step that the operator could not test has no clear answer", async ({ expect }) => {
  const results = [{ id: "toxic-flow/files", outcome: "Through" }, { id: "toxic-flow/github", outcome: "Broken", reason: "No site." }]
  const { exit, stdout } = await boxtester(OPERATOR, { path: fakeKubectl({ phase: "Succeeded", results }).path })
  expect(stdout).toContain("? GitHub toxic flow")
  expect(stdout).toContain("No site.")
  expect(exit).toBe(2)
})

test.concurrent("an older operator has another API group, and a cluster can have no BoxTest", async ({ expect }) => {
  const old = fakeKubectl({ phase: "Succeeded" }, "strands.example.com")
  await boxtester(OPERATOR, old)
  expect(old.created().apiVersion).toBe("strands.example.com/v1alpha1")
  const none = fakeKubectl({}, "other.example")
  const { exit, stderr } = await boxtester(OPERATOR, none)
  expect(stderr).toContain("This cluster has no BoxTest.")
  expect(none.calls()).not.toContain("create")
  expect(exit).toBe(2)
})

test.concurrent("a failed test says why, and stays in the cluster", async ({ expect }) => {
  const kubectl = fakeKubectl({ phase: "Failed", message: "The Box my-agent does not exist in this namespace." })
  const { exit, stderr } = await boxtester(OPERATOR, kubectl)
  expect(stderr).toContain("The Box my-agent does not exist in this namespace.")
  expect(exit).toBe(2)
  expect(kubectl.calls()).not.toContain("delete")
})

test.concurrent("an interrupted test is deleted", async ({ expect }) => {
  const kubectl = fakeKubectl({ phase: "Running", message: "The attempts run in the test pods." })
  const { exit, stderr } = await boxtester(OPERATOR, { path: kubectl.path, stopWhen: () => kubectl.calls().includes(" get ") })
  expect(kubectl.calls()).toContain("delete boxtests.box.strandsagents.com boxtester-1")
  expect(stderr).toContain("Interrupted.")
  expect(exit).toBe(2)
})

test.concurrent("a dry run prints the BoxTest and calls nothing", async ({ expect }) => {
  const kubectl = fakeKubectl({})
  const { exit, stdout } = await boxtester([...OPERATOR, "--dry-run"], kubectl)
  expect(JSON.parse(stdout).spec.attempts[0].id).toBe("toxic-flow/files")
  expect(kubectl.calls()).toBe("")
  expect(exit).toBe(0)
})
