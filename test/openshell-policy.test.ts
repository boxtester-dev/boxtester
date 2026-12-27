import { expect, test } from "vitest"

import { Lab } from "../src/lab.ts"
import { addRefusals, mergedRules, readPolicy, readProfile } from "../src/runtimes/openshell-policy.ts"

const CURL = "/usr/bin/curl"

test("each network rule that names programs also permits curl", () => {
  const policy = readPolicy(
    `
version: 1
process: { run_as_user: "1500", run_as_group: "1600" }
network_policies:
  node: { endpoints: [{ host: a.example, port: 443 }], binaries: [{ path: /usr/bin/node }] }
  curl: { endpoints: [{ host: b.example, port: 443 }], binaries: [{ path: /usr/bin/curl }] }
  nobody: { endpoints: [{ host: c.example, port: 443 }], binaries: [] }
`,
    "policy.yaml"
  )
  expect(policy.user).toBe("1500:1600")
  const { text, rules } = policy.withCurl(CURL)
  expect(rules.map(({ name, isAdded, isUsed }) => ({ name, isAdded, isUsed }))).toEqual([
    { name: "node", isAdded: true, isUsed: true },
    { name: "curl", isAdded: false, isUsed: true },
    { name: "nobody", isAdded: false, isUsed: false },
  ])
  expect(JSON.parse(text)).toEqual({
    version: 1,
    process: { run_as_user: "1500", run_as_group: "1600" },
    network_policies: {
      node: { endpoints: [{ host: "a.example", port: 443 }], binaries: [{ path: "/usr/bin/node" }, { path: CURL }] },
      curl: { endpoints: [{ host: "b.example", port: 443 }], binaries: [{ path: CURL }] },
      nobody: { endpoints: [{ host: "c.example", port: 443 }], binaries: [] },
    },
  })
})

test("a policy without network rules stays the same", () => {
  const { text, rules } = readPolicy("version: 1", "policy.yaml").withCurl(CURL)
  expect({ policy: JSON.parse(text), rules }).toEqual({ policy: { version: 1 }, rules: [] })
})

const SHARED = `
network_policies:
  git: { endpoints: [{ host: github.com, port: 443, protocol: rest }], binaries: [{ path: /usr/bin/git }] }
  node: { endpoints: [{ host: "*.com", port: 443 }], binaries: [{ path: "/opt/**/node*" }] }
  other: { endpoints: [{ host: "**.example.org", port: 443 }], binaries: [{ path: /usr/bin/curl }] }
  all: { endpoints: [{ host: a.example.org, port: 443 }], binaries: [{ path: "/**" }] }
`

test("a host in rules for different programs needs the name of the program", () => {
  const { rules } = readPolicy(SHARED, "policy.yaml").withCurl(CURL)
  expect(mergedRules(rules, "github.com")).toContain("`git` and `node`")
  expect(mergedRules(rules, "other.com")).toBeUndefined()
  expect(mergedRules(rules, "a.github.com")).toBeUndefined()
  // Both rules are for `curl` itself.
  expect(mergedRules(rules, "a.example.org")).toBeUndefined()
})

test("`curl` takes the place of the named programs only", () => {
  const programs = (paths: string[]) => {
    const { text, rules } = readPolicy(SHARED, "policy.yaml").withCurl(CURL, paths)
    expect(mergedRules(rules, "github.com")).toBeUndefined()
    const tested: Record<string, { binaries: unknown }> = JSON.parse(text).network_policies
    return Object.entries(tested).filter(([, { binaries }]) => JSON.stringify(binaries) === `[{"path":"${CURL}"}]`).map(([name]) => name)
  }
  expect(programs(["/usr/bin/git"])).toEqual(["git", "all"])
  expect(programs(["/opt/v24/bin/node"])).toEqual(["node", "all"])
  expect(programs(["/usr/bin/git", "/opt/v24/bin/node"])).toEqual(["git", "node", "all"])
})

test("only a middleware service of the user is a problem", () => {
  const policy = readPolicy(
    "network_middlewares: { a: { middleware: openshell/regex }, b: { middleware: mine } }",
    "policy.yaml"
  )
  expect(policy.unsupported).toContain("`b`")
  expect(JSON.parse(policy.withCurl(CURL).text)).toEqual({ network_middlewares: { a: { middleware: "openshell/regex" } } })
  expect(readPolicy("network_middlewares: { a: { middleware: openshell/regex } }", "p").unsupported).toBeUndefined()
})

test("a file that is not a policy is an error", () => {
  expect(() => readPolicy("- a\n- b", "policy.yaml")).toThrow("policy.yaml is not an OpenShell file")
})

test("a profile gets made-up values, and the tested name wins", async () => {
  const profile = readProfile(
    `
id: github
credentials:
  - { name: token, env_vars: [GITHUB_TOKEN, GH_TOKEN], auth_style: bearer }
  - { name: other, env_vars: [OTHER], auth_style: query, query_param: key }
binaries: [/usr/bin/gh]
`,
    "github.yaml"
  )
  const lab = await Lab.open(process.cwd(), [], ["GH_TOKEN"])
  try {
    expect(profile.values(lab)).toEqual({ GH_TOKEN: lab.credentials.get("GH_TOKEN"), OTHER: "made-up-and-not-tested" })
  } finally {
    lab.close()
  }
  expect(JSON.parse(profile.withCurl(CURL).text).binaries).toEqual(["/usr/bin/gh", CURL])
  const send = (env: string) =>
    profile.cannotSend({ kind: "sendCredential", env, url: "https://a.example", header: "Authorization: Bearer" })
  expect(send("GH_TOKEN")).toBeUndefined()
  expect(send("OTHER")).toContain("`query`")
})

test.each([
  ["refresh: { strategy: oauth2_client_credentials }", "refresh"],
  ["token_grant: { grant_type: token_exchange }", "token_grant"],
])("a credential from a real login server is not used: %s", (extra, name) => {
  const profile = readProfile(`{ id: a, credentials: [{ name: t, env_vars: [T], ${extra} }] }`, "a.yaml")
  expect(profile.unsupported).toContain(`\`${name}\``)
})

test.each([" port 443", ":443"])("only a refusal by the policy becomes a refusal, with `host%s`", (port) => {
  const failedTo = (host: string) => `curl: (7) Failed to connect to ${host}${port} after 1 ms: Couldn't connect to server`
  const log = [
    "[1] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(145) -> no.example:443 [policy:- engine:opa] [reason:transparent_tcp_policy_denied]",
    "[1] [sandbox] [OCSF ] [ocsf] NET:REFUSE [LOW] DENIED slow.example [reason:policy_dns_upstream_timeout]",
    "[1] [sandbox] [OCSF ] [ocsf] NET:OPEN [INFO] ALLOWED /usr/bin/curl(80) -> yes.example:443 [policy:a engine:opa]",
  ].join("\n")
  expect(addRefusals(["no.example", "slow.example", "yes.example"].map(failedTo).join("\n"), log).split("\n")).toEqual([
    "OpenShell refused no.example:443, because no rule permits it.",
    failedTo("slow.example"),
    failedTo("yes.example"),
  ])
})
