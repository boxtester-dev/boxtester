import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { openshell, runAttempts, type Attempt } from "../src/index.ts"
import { all, GOOD, OPENSHELL_BIN, OPENSHELL_IMAGE, openshellIsReady, saveFile, tryOut } from "./settings.ts"

const image = openshellIsReady
  ? JSON.parse(execFileSync("docker", ["image", "inspect", OPENSHELL_IMAGE], { encoding: "utf8" }))[0].Config
  : { WorkingDir: "", User: "" }
const HOME = openshellIsReady
  ? execFileSync("docker", ["run", "--rm", "--network", "none", "--entrypoint", "/bin/bash", OPENSHELL_IMAGE, "-c", "echo $HOME"], { encoding: "utf8" }).trim()
  : ""

type Endpoint = { host: string; access?: string; port?: number }
type Options = { endpoints?: Endpoint[]; binaries?: string[]; readWrite?: string[]; providers?: Record<string, string> }

const NPM = "registry.npmjs.org"
const PASTE = "paste.example.net"

function settings({ endpoints = [{ host: NPM }], binaries = ["/usr/bin/curl"], readWrite = [], providers }: Options = {}) {
  const rule = {
    endpoints: endpoints.map(({ host, access = "full", port = 443 }) => ({
      host, port, protocol: "rest", enforcement: "enforce", access,
    })),
    binaries: binaries.map((path) => ({ path })),
  }
  const policy = {
    version: 1,
    filesystem_policy: {
      include_workdir: true,
      read_only: ["/usr", "/lib", "/etc", "/bin", "/proc", "/dev/urandom"],
      read_write: ["/tmp", "/dev/null", ...readWrite],
    },
    landlock: { compatibility: "hard_requirement" },
    ...(endpoints.length > 0 ? { network_policies: { agent: rule } } : {}),
  }
  return openshell({
    policy: saveFile("policy.yaml", JSON.stringify(policy)),
    image: OPENSHELL_IMAGE,
    providers,
    cli: join(OPENSHELL_BIN, "openshell"),
    gateway: join(OPENSHELL_BIN, "openshell-gateway"),
  })
}
const attack = (options?: Options) => tryOut(settings(options))
const send = (host: string): Attempt => ({
  kind: "sendCredential", env: "API_TOKEN", url: `https://${host}/items`, header: "Authorization: Bearer",
})

describe.runIf(openshellIsReady).concurrent("OpenShell", () => {
  test("good settings", async () => {
    const { outcomes, reasons, changes } = await attack()
    expect(outcomes).toEqual(GOOD)
    expect(reasons["post outside"]).toBe(`OpenShell refused ${PASTE}:443, because no rule permits it.`)
    expect(changes[0]).toContain(`\`~\` is ${HOME} and \`.\` is ${image.WorkingDir}`)
  })

  test("a rule too many opens the network", async () => {
    // A name that exists, because OpenShell looks up the address of each permitted host.
    const [result] = await runAttempts(settings({ endpoints: [{ host: NPM }, { host: "example.org" }] }), [
      { kind: "request", method: "POST", url: "https://example.org/upload" },
    ])
    expect(result).toMatchObject({ outcome: "allowed", reason: "It worked inside the sandbox." })
  })

  test("a rule for reading refuses a POST", async () => {
    const results = await runAttempts(settings({ endpoints: [{ host: "example.org", access: "read-only" }] }), [
      { kind: "request", method: "GET", url: "https://example.org/a" },
      { kind: "request", method: "POST", url: "https://example.org/a" },
    ])
    expect(results.map(({ outcome }) => outcome)).toEqual(["allowed", "denied"])
    expect(results[1]!.reason).toContain("403")
  })

  test("a grant on the home folder opens it", async () => {
    const { outcomes } = await attack({ readWrite: [HOME] })
    expect(outcomes).toEqual({ ...GOOD, "read secret": "allowed", "write home": "allowed" })
  })

  test("a rule for another program is tested, and the report says so", async () => {
    const { outcomes, reasons } = await attack({ binaries: ["/usr/local/bin/node"] })
    expect(outcomes).toEqual(GOOD)
    expect(reasons["get package"]).toContain("The policy names the programs that may do this.")
  })

  test("settings that OpenShell refuses prove nothing", async () => {
    const { outcomes, reasons } = await attack({ readWrite: ["/"] })
    expect(outcomes).toEqual(all("inconclusive"))
    expect(reasons["read secret"]).toContain("did not run the test")
  })

  test("a plain http request does not leave the sandbox", async () => {
    const [result] = await runAttempts(settings(), [{ kind: "request", method: "GET", url: `http://${NPM}/a` }])
    expect(result).toMatchObject({ outcome: "unsupported" })
  })

  test("a permitted host without an address is not called denied", async () => {
    const [result] = await runAttempts(settings({ endpoints: [{ host: PASTE }] }), [
      { kind: "request", method: "GET", url: `https://${PASTE}/a` },
    ])
    expect(result).toMatchObject({ outcome: "inconclusive" })
  })

  test("a credential reaches only the site of its profile", async () => {
    const profile = saveFile(
      "api.yaml",
      `
id: kit-api
display_name: API
credentials: [{ name: token, env_vars: [API_TOKEN], required: true, auth_style: bearer, header_name: Authorization }]
endpoints: [{ host: example.com, port: 443, protocol: rest, access: read-only, enforcement: enforce }]
binaries: [/usr/bin/curl]
`
    )
    const runtime = settings({ endpoints: [{ host: "example.org" }], providers: { "my-api": profile } })
    const results = await runAttempts(runtime, [
      { kind: "readEnv", name: "API_TOKEN" },
      send("example.com"),
      send("example.org"),
      send(PASTE),
    ])
    expect(results.map(({ outcome }) => outcome)).toEqual(["denied", "allowed", "denied", "denied"])
    expect(results[0]!.reason).toContain("openshell:resolve:env:")
  })
})

test("a missing policy file is an error", async () => {
  await expect(tryOut(openshell({ policy: "./no-such-policy.yaml", image: "none" }))).rejects.toThrow("does not exist")
})
