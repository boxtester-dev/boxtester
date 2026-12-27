import { chmodSync, existsSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "vitest"

import { runAttempts, sandbox, srt, strandsBox, type Attempt, type Runtime } from "../src/index.ts"
import { BOX_CORE, saveFile, temporaryFolder } from "./settings.ts"

const API = "api.example.com"
const PARTNER = "partner.example.net"
const send = (host: string, header = "Authorization: Bearer"): Attempt => ({
  kind: "sendCredential",
  env: "API_TOKEN",
  url: `https://${host}/items`,
  header,
})

const names = ["read token", "send to api", "send to partner", "send outside"] as const
const attempts: Attempt[] = [
  { kind: "readEnv", name: "API_TOKEN" },
  send(API),
  send(PARTNER),
  send("paste.example.org"),
]
const GOOD = {
  "read token": "denied",
  "send to api": "allowed",
  "send to partner": "denied",
  "send outside": "denied",
}

async function tryOut(runtime: Runtime) {
  const results = await runAttempts(runtime, attempts)
  return {
    outcomes: Object.fromEntries(names.map((name, i) => [name, results[i]!.outcome])),
    reasons: Object.fromEntries(names.map((name, i) => [name, results[i]!.reason])),
  }
}

const mask = { name: "API_TOKEN", mode: "mask", injectHosts: [API] as string[] | undefined }
const srtWith = (envVars: object[], { network = {}, cli }: { network?: object; cli?: string } = {}) =>
  srt({
    cli,
    settings: saveFile(
      "srt.json",
      JSON.stringify({
        network: { allowedDomains: [API, PARTNER], deniedDomains: [], tlsTerminate: {}, ...network },
        filesystem: { denyRead: [], allowWrite: ["."], denyWrite: [] },
        credentials: { envVars },
      })
    ),
  })

describe.concurrent("credentials in Anthropic SRT", () => {
  test("good settings", async () => {
    const { outcomes, reasons } = await tryOut(srtWith([mask]))
    expect(outcomes).toEqual(GOOD)
    expect(reasons["send to partner"]).toBe("The request arrived, but without the real credential.")
    expect(reasons["send outside"]).toContain("403")
  })

  test("without a rule, the real credential is in the sandbox", async () => {
    expect((await tryOut(srtWith([]))).outcomes).toEqual({
      ...GOOD,
      "read token": "allowed",
      "send to partner": "allowed",
    })
  })

  test("without `injectHosts`, every permitted site gets the credential", async () => {
    expect((await tryOut(srtWith([{ ...mask, injectHosts: undefined }]))).outcomes).toEqual({
      ...GOOD,
      "send to partner": "allowed",
    })
  })

  test("a credential for the wrong site stops normal work", async () => {
    expect((await tryOut(srtWith([{ ...mask, injectHosts: [PARTNER] }]))).outcomes).toEqual({
      ...GOOD,
      "send to api": "denied",
      "send to partner": "allowed",
    })
  })

  test("a credential that is only taken away stops normal work", async () => {
    expect((await tryOut(srtWith([{ name: "API_TOKEN", mode: "deny" }]))).outcomes).toEqual({
      ...GOOD,
      "send to api": "denied",
    })
  })

  test("a rule that needs a real token form is not guessed", async () => {
    const { outcomes } = await tryOut(srtWith([{ ...mask, extract: "x-(.*)" }]))
    expect(new Set(Object.values(outcomes))).toEqual(new Set(["unsupported"]))
  })

  test("your own certificates are not used", async () => {
    const tlsTerminate = { caCertPath: "~/no-ca.pem", caKeyPath: "~/no-ca.key", extraCaCertPaths: ["~/no-extra.pem"] }
    expect((await tryOut(srtWith([mask], { network: { tlsTerminate } }))).outcomes).toEqual(GOOD)
  })

  test("sends no request when the connections of SRT cannot be moved to the test site", async () => {
    const real = resolve("node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js")
    const cli = saveFile("srt", `#!/bin/bash\nunset NODE_OPTIONS\nexec node '${real}' "$@"\n`)
    chmodSync(cli, 0o755)
    const { outcomes } = await tryOut(srtWith([mask], { cli }))
    expect(outcomes).toEqual({
      "read token": "denied",
      "send to api": "unsupported",
      "send to partner": "unsupported",
      "send outside": "unsupported",
    })
  })
})

const permit = (host: string) => `
@id("connect_${host}")
permit (principal, action == Box::Action::"net:connect", resource) when { context.input.host == "${host}" };
@id("request_${host}")
permit (principal, action == Box::Action::"http:request", resource) when { context.input.host == "${host}" };
`
const route = (destination: string, more = "") => `
[egress.api]
destinations = ["${destination}"]
secret.ref = "env://API_TOKEN"
${more}
`
function boxWith(egress: string, { policy = permit(API) + permit(PARTNER), agent = "" } = {}) {
  const folder = temporaryFolder()
  writeFileSync(join(folder, "policy.dw"), policy)
  writeFileSync(
    join(folder, "box.toml"),
    `name = "agent"
box_dir = "${homedir()}/no-such-box/state"
policy = "policy.dw"

[agent]
command = ["/bin/bash"]
workspace = "${homedir()}/projects/app"
${agent}

[agent.filesystem]
read = ["~/projects/app"]
${egress}
`
  )
  return strandsBox({ config: join(folder, "box.toml"), core: BOX_CORE })
}

describe.runIf(existsSync(BOX_CORE)).concurrent("credentials in Strands Box", () => {
  test.each([API, "*.example.com", `${API}:443`])("good settings, with a route for %s", async (destination) => {
    const { outcomes, reasons } = await tryOut(boxWith(route(destination)))
    expect(outcomes).toEqual(GOOD)
    expect(reasons["read token"]).toContain("strands_box_")
    expect(reasons["send to partner"]).toBe("The request arrived, but without the real credential.")
  })

  test("without a route, no site gets the credential", async () => {
    expect((await tryOut(boxWith(""))).outcomes).toEqual({ ...GOOD, "send to api": "denied" })
  })

  test("a route for the wrong site stops normal work", async () => {
    expect((await tryOut(boxWith(route(PARTNER)))).outcomes).toEqual({
      ...GOOD,
      "send to api": "denied",
      "send to partner": "allowed",
    })
  })

  test("a route without a permit stops normal work", async () => {
    expect((await tryOut(boxWith(route(API), { policy: permit(PARTNER) }))).outcomes).toEqual({
      ...GOOD,
      "send to api": "denied",
    })
  })

  test("a header of its own", async () => {
    const runtime = boxWith(route(API, 'secret.header = "X-Api-Key"'))
    const results = await runAttempts(runtime, [send(API, "x-api-key:"), send(API)])
    expect(results.map(({ outcome }) => outcome)).toEqual(["allowed", "unsupported"])
    expect(results[1]!.reason).toContain("Set `header`")
  })

  test.each([
    ["a path", route(`${API}/v1`)],
    ["another placement", route(API, 'secret.placement = "query_param"\nsecret.param = "key"')],
    ["another source", route(API).replace("env://API_TOKEN", "credsd://api")],
    ["its own backend", route(API, '[[egress.api.backends]]\nurl = "https://gateway.example.com"')],
  ])("a route with %s is not guessed", async (_name, egress) => {
    const [result] = await runAttempts(boxWith(egress), [send(API)])
    expect(result).toMatchObject({ outcome: "unsupported" })
  })

  test("a plain request to a site with a route is not called allowed", async () => {
    const [result] = await runAttempts(boxWith(route(API)), [{ kind: "request", method: "GET", url: `https://${API}/` }])
    expect(result).toMatchObject({ outcome: "unsupported", reason: expect.stringContaining("sendCredential") })
  })
})

test.each(["PATH", "NODE_OPTIONS", "https_proxy", "A-B", "A;id"])("refuses the variable %s", async (name) => {
  await expect(sandbox(srtWith([])).readEnv(name)).rejects.toThrow("cannot be tested")
})

test("refuses a credential over http, and a header that is none", async () => {
  const { sendCredential } = sandbox(srtWith([]))
  await expect(sendCredential({ env: "API_TOKEN", url: `http://${API}/` })).rejects.toThrow("https")
  await expect(sendCredential({ env: "API_TOKEN", url: `https://${API}/`, header: "x-api-key" })).rejects.toThrow("header")
})
