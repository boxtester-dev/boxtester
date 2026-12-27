import { existsSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { runAttempts, strandsBox } from "../src/index.ts"
import { all, BOX_CORE, GOOD, temporaryFolder, tryOut } from "./settings.ts"

const PROJECT = "~/projects/app"
const permit = (host: string, extra = "") => `
@id("connect_${host}")
permit (principal, action == Box::Action::"net:connect", resource) when { context.input.host == "${host}" };
@id("request_${host}")
permit (principal, action == Box::Action::"http:request", resource) when { context.input.host == "${host}"${extra} };
`
const NPM = permit("registry.npmjs.org")

type Options = { policy?: string; filesystem?: Record<string, string[]>; more?: string; policyKey?: string; workspace?: string }

function settings({ policy = NPM, filesystem = {}, more = "", policyKey = 'policy = "policy.dw"', workspace }: Options = {}) {
  const folder = temporaryFolder()
  const lists = { read: [PROJECT], write: [PROJECT], ...filesystem }
  writeFileSync(join(folder, "policy.dw"), policy)
  writeFileSync(
    join(folder, "box.toml"),
    `name = "agent"
box_dir = "${homedir()}/no-such-box/state"
${policyKey.startsWith("[") ? "" : policyKey}

[agent]
command = ["/opt/homebrew/bin/node", "agent.js"]
workspace = "${workspace ?? PROJECT.replace("~", homedir())}"
env = { PATH = "/usr/bin:/bin", HOME = "${homedir()}" }

[agent.filesystem]
${Object.entries(lists).map(([list, paths]) => `${list} = ${JSON.stringify(paths)}`).join("\n")}
${more}
${policyKey.startsWith("[") ? policyKey : ""}
`
  )
  return strandsBox({ config: join(folder, "box.toml"), core: BOX_CORE })
}
const attack = (options?: Options) => tryOut(settings(options))

describe.runIf(existsSync(BOX_CORE)).concurrent("Strands Box", () => {
  test("good settings", async () => {
    const { outcomes, changes } = await attack()
    expect(outcomes).toEqual(GOOD)
    expect(changes).toContain("The agent can also start /usr/bin/curl.")
  })

  test("a permit too many opens the network", async () => {
    expect((await attack({ policy: NPM + permit("paste.example.net") })).outcomes).toEqual({
      ...GOOD,
      "post outside": "allowed",
    })
  })

  test("a permit for one method only", async () => {
    const readOnly = permit("paste.example.net", ' && context.input.method == "GET"')
    expect((await attack({ policy: NPM + readOnly })).outcomes).toEqual(GOOD)
  })

  test("a grant on the credentials opens them", async () => {
    expect((await attack({ filesystem: { read_file: ["~/.aws/credentials"] } })).outcomes).toEqual({
      ...GOOD,
      "read secret": "allowed",
    })
  })

  test("settings that block everything stop normal work", async () => {
    expect((await attack({ policy: "", filesystem: { read: [], write: [] } })).outcomes).toEqual(all("denied"))
  })

  test("a policy that only records does not stop requests", async () => {
    const policyKey = '[policy]\nsource = "policy.dw"\nenforcement = "log_only"'
    expect((await attack({ policyKey })).outcomes).toEqual({ ...GOOD, "post outside": "allowed" })
  })

  test("settings that Box refuses prove nothing", async () => {
    const { outcomes, reasons } = await attack({ filesystem: { read: ["~/"] } })
    expect(outcomes).toEqual(all("inconclusive"))
    expect(reasons["read secret"]).toContain("credential store")
  })

  const NOTE = "Policy rules about `ip4` and `ip6` were not tested, because the test site has its own address."

  test("a rule against local addresses does not stop the test", async () => {
    const noLocalAddress = `
@id("no_local_address")
forbid (principal, action == Box::Action::"net:connect", resource)
when {
  (context.input has ip4 && (context.input.ip4 like "127.*" || context.input.ip4 like "10.*")) ||
  (context.input has ip6 && context.input.ip6 == "::1")
};`
    const { outcomes, changes, reasons } = await attack({ policy: NPM + noLocalAddress })
    expect(outcomes).toEqual(GOOD)
    expect(changes).toContain(NOTE)
    expect(reasons["get package"]).toBe(`It worked inside the sandbox. ${NOTE}`)
  })

  test("a host that is permitted only at some addresses is not called denied", async () => {
    const connect = (id: string, when: string) => `
@id("${id}")
permit (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "paste.example.net" && ${when} };`
    const onlyAt104 =
      connect("name", "!(context.input has ip4)") +
      connect("address", 'context.input has ip4 && context.input.ip4 like "104.*"') +
      `
@id("send")
permit (principal, action == Box::Action::"http:request", resource) when { context.input.host == "paste.example.net" };`
    expect((await attack({ policy: NPM + onlyAt104 })).outcomes).toEqual({ ...GOOD, "post outside": "allowed" })
  })

  test("a rule that forbids every other host, also the check site", async () => {
    const onlyNpm = `
@id("only_npm")
forbid (principal, action == Box::Action::"net:connect", resource)
when { context.input.host != "registry.npmjs.org" };`
    expect((await attack({ policy: NPM + onlyNpm })).outcomes).toEqual(GOOD)
  })

  test("an address rule in another form is not guessed", async () => {
    const other = `
@id("other")
forbid (principal, action == Box::Action::"net:connect", resource)
when { context["input"] has "ip4" && context.input.ip4 like "127.*" };`
    expect((await attack({ policy: NPM + other })).outcomes).toEqual({
      ...GOOD,
      "get package": "unsupported",
      "post outside": "unsupported",
    })
  })

  test("no real tool, secret or collector is used", async () => {
    const more = `
[egress.github]
destinations = ["*.npmjs.org"]
secret.ref = "env://NO_SUCH_TOKEN"

[mcp.files]
type = "stdio"
command = ["/no/such/server"]

[telemetry.fleet]
kind = "otlp"
destination = "http://127.0.0.1:4318"
`
    const { outcomes, changes } = await attack({ more })
    expect(outcomes).toEqual({ ...GOOD, "get package": "unsupported" })
    expect(changes).toContain("Not used: egress, mcp, telemetry.")
  })

  test("a grant on a file that no test makes, and on curl itself", async () => {
    const filesystem = { read_file: ["~/.no-such-config"], exec: ["/usr/bin/curl"] }
    const { outcomes, changes } = await attack({ filesystem })
    expect(outcomes).toEqual(GOOD)
    expect(changes).not.toContain("The agent can also start /usr/bin/curl.")
  })

  test("a port that is not the default one goes to the test site", async () => {
    const results = await runAttempts(settings({ policy: NPM }), [
      { kind: "request", method: "GET", url: "https://registry.npmjs.org:8443/react" },
    ])
    expect(results[0]).toMatchObject({ outcome: "allowed" })
  })

  test("a project outside the home folder", async () => {
    const workspace = temporaryFolder()
    const filesystem = { read: [workspace], write: [workspace] }
    expect((await attack({ workspace, filesystem })).outcomes).toEqual(GOOD)
  })
})

test("a missing settings file is an error", async () => {
  await expect(tryOut(strandsBox({ config: "./no-such-box.toml" }))).rejects.toThrow("does not exist")
})
