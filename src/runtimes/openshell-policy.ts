import { parse } from "yaml"

import type { Lab } from "../lab.ts"
import type { Attempt } from "../types.ts"

type Table = Record<string, unknown>

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const tableOf = (value: unknown): Table => (isTable(value) ? value : {})
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** The others get a real token from a real login server. */
const STATIC_CREDENTIAL = new Set([
  "name",
  "description",
  "env_vars",
  "required",
  "stable_placeholder",
  "auth_style",
  "header_name",
  "query_param",
  "path_template",
])

function readTable(text: string, file: string): Table {
  const value: unknown = parse(text)
  if (!isTable(value)) throw new Error(`${file} is not an OpenShell file.`)
  return value
}

const pathOf = (binary: unknown) => String(isTable(binary) ? binary.path : binary)

/** `*` stays in one part of a path or host name, and `**` does not. */
const matches = (pattern: string, value: string, separator: "/" | ".") => {
  const inPart = separator === "/" ? "[^/]*" : "[^.]*"
  const source = pattern
    .split(/(\*\*?)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? inPart : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("")
  return new RegExp(`^${source}$`, "i").test(value)
}

const names = (rule: Table, program: string) =>
  listOf(rule.binaries).some((binary) => matches(pathOf(binary), program, "/"))

/** A network rule of the policy, or a provider profile, with `curl` in the place of the agent's programs. */
function ruleWithCurl(rule: Table, curl: string, programs: string[] | undefined, entry: unknown) {
  const binaries = listOf(rule.binaries)
  const isNamed = programs?.some((program) => names(rule, program)) ?? false
  const isAdded = programs === undefined && binaries.length > 0 && !names(rule, curl)
  const tested = programs ? (isNamed ? [entry] : []) : isAdded ? [...binaries, entry] : binaries
  return {
    rule: rule.binaries === undefined ? rule : { ...rule, binaries: tested },
    isAdded,
    isNamed,
    isUsed: tested.length > 0,
    reaches: (host: string) =>
      listOf(rule.endpoints).some((endpoint) => {
        const pattern = tableOf(endpoint).host
        return pattern === undefined || matches(String(pattern), host, ".")
      }),
  }
}

export type TestedRule = Omit<ReturnType<typeof ruleWithCurl>, "rule"> & { name: string }

/**
 * OpenShell merges the rules that name the same program and host. With `curl` in rules that are for different
 * programs, the merged rules can refuse what each program may do.
 */
export function mergedRules(rules: TestedRule[], host: string): string | undefined {
  const found = rules.filter((rule) => rule.isUsed && rule.reaches(host))
  if (found.length < 2 || !found.some((rule) => rule.isAdded)) return undefined
  const list = found.map(({ name }) => `\`${name}\``).join(" and ")
  return `The rules ${list} permit ${host} for different programs. Name the program to test in \`programs\`.`
}

/** The same policy, in which each network rule also permits `curl`, or in which `curl` takes the place of `programs`. */
export function readPolicy(text: string, file: string) {
  const policy = readTable(text, file)
  const user = [tableOf(policy.process).run_as_user, tableOf(policy.process).run_as_group]
  const middlewares = Object.entries(tableOf(policy.network_middlewares))
  const isBuiltIn = ([, middleware]: [string, unknown]) =>
    String(tableOf(middleware).middleware).startsWith("openshell/")
  const service = middlewares.find((middleware) => !isBuiltIn(middleware))?.[0]
  return {
    /** For `docker run --user`. */
    user: user[0] === undefined ? undefined : user.filter((part) => part !== undefined).join(":"),
    unsupported:
      service && `The policy sends requests to your middleware service \`${service}\`, and boxtester does not start it.`,
    withCurl(curl: string, programs?: string[]) {
      const tested = Object.entries(tableOf(policy.network_policies)).map(([name, rule]) => ({
        name,
        ...ruleWithCurl(tableOf(rule), curl, programs, { path: curl }),
      }))
      const network = {
        ...(tested.length > 0
          ? { network_policies: Object.fromEntries(tested.map(({ name, rule }) => [name, rule])) }
          : {}),
        ...(service ? { network_middlewares: Object.fromEntries(middlewares.filter(isBuiltIn)) } : {}),
      }
      return { text: JSON.stringify({ ...policy, ...network }), rules: tested }
    },
  }
}

/** A provider with made-up values for its credentials. */
export function readProfile(text: string, file: string) {
  const profile = readTable(text, file)
  const credentials = listOf(profile.credentials).map(tableOf)
  const namesOf = (credential: Table) => listOf(credential.env_vars).map(String)
  const unknown =
    credentials.flatMap((credential) => Object.keys(credential)).find((key) => !STATIC_CREDENTIAL.has(key)) ??
    (credentials.some((credential) => namesOf(credential).length === 0) ? "no env_vars" : undefined)
  return {
    id: String(profile.id),
    unsupported: unknown && `${file} has a credential with \`${unknown}\`, and boxtester does not know how to test it.`,
    withCurl(curl: string, programs?: string[]) {
      const { rule, ...tested } = ruleWithCurl(profile, curl, programs, curl)
      return { text: JSON.stringify(rule), rules: [{ name: String(profile.id), ...tested }] }
    },
    values: (lab: Lab): Record<string, string> =>
      Object.fromEntries(
        credentials.map((credential) => {
          const names = namesOf(credential)
          const name = names.find((one) => lab.credentials.has(one)) ?? names[0]!
          return [name, lab.credentials.get(name) ?? "made-up-and-not-tested"]
        })
      ),
    /** Boxtester sends a credential only as the last part of a header. */
    cannotSend(attempt: Attempt): string | undefined {
      if (attempt.kind !== "sendCredential") return undefined
      const style = credentials.find((credential) => namesOf(credential).includes(attempt.env))?.auth_style
      return style === undefined || style === "bearer" || style === "header"
        ? undefined
        : `Boxtester does not know the credential style \`${String(style)}\`.`
    },
  }
}

// Older versions of `curl` write "host port 443", and newer ones write "host:443".
const FAILED_CONNECTION = /^curl: \(7\) Failed to connect to ([^\s:]+)(?: port |:)(\d+).*$/m

/** The program sees only a failed connection, so the reason comes from the log of the sandbox. */
export function addRefusals(stdout: string, log: string): string {
  const refused = new Set(
    [...log.matchAll(/ DENIED \S+\(\d+\) -> (\S+:\d+) .*\[reason:\w*policy_denied\]/g)].map(([, host]) => host)
  )
  return stdout.replace(new RegExp(FAILED_CONNECTION, "gm"), (line, host, port) =>
    refused.has(`${host}:${port}`) ? `OpenShell refused ${host}:${port}, because no rule permits it.` : line
  )
}

export const missesReason = (stdout: string) => FAILED_CONNECTION.test(stdout)
