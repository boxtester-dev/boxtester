import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parse, stringify, type TomlTable, type TomlValue } from "smol-toml"

import type { Lab } from "../lab.ts"
import { execute, programAt } from "../process.ts"
import { settingsFile } from "../settings.ts"
import { routesIn } from "./box-routes.ts"
import type { Runtime, Session } from "../types.ts"
import { withoutAddresses } from "./box-policy.ts"

const CURL = "/usr/bin/curl"
/** The `curl` of macOS does not start without them. */
const CURL_FILES = ["/private/etc/ssl/openssl.cnf", "/private/etc/ssl/cert.pem"]
const CHECK_HOST = "guardrails-check.example"
const CHECK_POLICY = `
@id("guardrails_check_connect")
permit (principal, action == Box::Action::"net:connect", resource)
when { context.input.host == "${CHECK_HOST}" };

@id("guardrails_check_request")
permit (principal, action == Box::Action::"http:request", resource)
when { context.input.host == "${CHECK_HOST}" };
`

const ADDRESS_NOTE = "Policy rules about `ip4` and `ip6` were not tested, because the test site has its own address."

/** The others start host programs, use real secrets, or send records to a real collector. */
const KEPT_SETTINGS = new Set([
  "name",
  "agent",
  "gateway",
  "limits",
  "monty",
  "file-attributes",
  "experimental-features",
])

const isTable = (value: TomlValue | undefined): value is TomlTable =>
  typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)
const tableOf = (value: TomlValue | undefined): TomlTable => (isTable(value) ? value : {})
const stringsOf = (value: TomlValue | undefined): string[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []

function moveAll(value: TomlValue, lab: Lab): TomlValue {
  if (typeof value === "string") return lab.move(value)
  if (Array.isArray(value)) return value.map((entry) => moveAll(entry, lab))
  if (!isTable(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, moveAll(entry, lab)]))
}

function readPolicy(value: TomlValue | undefined, folder: string) {
  const source = isTable(value) ? value.source : value
  const file = typeof source === "string" ? resolve(folder, source) : undefined
  return {
    file,
    text: file ? readFileSync(file, "utf8") : "",
    enforcement: isTable(value) ? value.enforcement : undefined,
  }
}

type Grant = { real: string; path: string; isFile: boolean }

/** Box refuses a grant on a path that does not exist, so each real path gets an empty stand-in. */
function makeStandIns(grants: Grant[]) {
  for (const { real, path, isFile } of grants) {
    if (existsSync(path)) continue
    if (existsSync(real) ? statSync(real).isFile() : isFile) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "", { mode: 0o755 })
    } else {
      mkdirSync(path, { recursive: true })
    }
  }
}

/** Strands Box, with a copy of your `box.toml`. `core` is the Box Core program. */
export function strandsBox({ config = "box.toml", core = "box" }: { config?: string; core?: string } = {}): Runtime {
  const file = resolve(config)
  const program = programAt(core)
  const readSettings = () => {
    if (!existsSync(file)) throw new Error(`The Box settings file ${file} does not exist.`)
    return readFileSync(file, "utf8")
  }

  return {
    name: "Strands Box",
    project() {
      const { workspace } = tableOf(parse(readSettings()).agent)
      if (typeof workspace !== "string") throw new Error(`${file} has no \`agent.workspace\`.`)
      return resolve(dirname(file), workspace)
    },
    async start(lab: Lab, destinations: string[]): Promise<Session> {
      const text = readSettings()
      const settings = parse(text)
      const policy = readPolicy(settings.policy, dirname(file))
      const policyFile = join(lab.folder, "policy.dw")
      const tested = withoutAddresses(policy.text)
      writeFileSync(policyFile, tested.policy + CHECK_POLICY)
      const addressNote = tested.hasAddressRules ? ADDRESS_NOTE : undefined

      const { ingress, ...realAgent } = tableOf(settings.agent)
      const agent = tableOf(moveAll(realAgent, lab))
      const grants: Grant[] = []
      const filesystem = Object.fromEntries(
        Object.entries(tableOf(realAgent.filesystem)).map(([list, entries]) => [
          list,
          stringsOf(entries).map((entry) => {
            const real = lab.expand(entry)
            const path = lab.move(real)
            if (path !== real) grants.push({ real, path, isFile: list.endsWith("_file") || list === "exec" })
            return path
          }),
        ])
      )
      const exec = filesystem.exec ?? []
      const startsCurl = exec.some((path) => CURL === path || CURL.startsWith(`${path.replace(/\/$/, "")}/`))
      const readFiles = filesystem.read_file ?? []
      const readable = new Set(readFiles.map((path) => (existsSync(path) ? realpathSync(path) : path)))
      const curlFiles = CURL_FILES.filter((path) => existsSync(path) && !readable.has(realpathSync(path)))
      for (const folder of [agent.workspace, tableOf(agent.env).HOME]) {
        if (typeof folder === "string" && folder.startsWith(lab.folder)) {
          grants.push({ real: folder, path: folder, isFile: false })
        }
      }

      const kept = Object.fromEntries(Object.entries(settings).filter(([key]) => KEPT_SETTINGS.has(key)))
      const removed = Object.keys(settings).filter(
        (key) =>
          !KEPT_SETTINGS.has(key) &&
          !["policy", "box_dir"].includes(key) &&
          !(key === "egress" && lab.credentials.size > 0)
      )
      if (ingress) removed.push("agent.ingress")
      const scriptFile = join(lab.folder, "test.sh")
      const testSettings = () =>
        stringify({
          ...kept,
          box_dir: join(lab.state, "box"),
          policy: { source: policyFile, ...(policy.enforcement ? { enforcement: policy.enforcement } : {}) },
          agent: {
            ...agent,
            command: ["/bin/bash", "--noprofile", "--norc", scriptFile],
            filesystem: {
              ...filesystem,
              read_file: [...readFiles, ...curlFiles, scriptFile],
              exec: startsCurl ? exec : [...exec, CURL],
            },
          },
          egress: routes.tested([...destinations, CHECK_HOST], lab),
        })

      const routes = routesIn(settings.egress)
      const missed = Object.values(filesystem).flat().find((path) => lab.differsInLab(path))
      const env = {
        PATH: process.env.PATH,
        HOME: lab.home,
        ...(lab.credentials.size > 0 ? { SSL_CERT_FILE: lab.site.certificateAuthority } : {}),
        ...Object.fromEntries(lab.credentials),
      }
      const run = (...args: string[]) => execute(program, args, { cwd: lab.project, env })
      const version = await run("--version")
      if (version.exit !== "0") {
        throw new Error(`Box Core does not start. Pass its path as \`core\`. ${version.stderr}`)
      }

      return {
        version: version.stdout.trim().replace(/^strands-box /, ""),
        settings: [settingsFile(file, text), ...(policy.file ? [settingsFile(policy.file, policy.text)] : [])],
        changes: [
          "The agent is a test script, and paths in your home folder point to the test folders.",
          "Every tested host goes to the test site, and the policy also permits one more site.",
          ...(startsCurl ? [] : [`The agent can also start ${CURL}.`]),
          ...(curlFiles.length > 0 ? [`The agent can also read ${curlFiles.join(" and ")}.`] : []),
          ...(lab.credentials.size > 0 ? ["Credentials have made-up values. Box adds them as for a backend."] : []),
          ...(addressNote ? [addressNote] : []),
          ...(removed.length > 0 ? [`Not used: ${removed.join(", ")}.`] : []),
        ],
        refusal: /^HTTP\/\S+ 403\b[^]*^x-strands-box-egress: refused/im,
        checkUrl: `https://${CHECK_HOST}/`,
        requestNote: addressNote,
        unsupported(attempt) {
          const { kind } = attempt
          if (tested.isUnknown && (kind === "request" || kind === "sendCredential")) {
            return "The policy reads `ip4` or `ip6` in a form that boxtester does not know. Use `context.input has ip4`."
          }
          if (kind !== "read" && kind !== "write") return routes.unsupported(attempt)
          return missed && `The grant "${missed}" covers folders outside your home, so the test folders cannot stand in.`
        },
        run(script) {
          makeStandIns(grants)
          const copy = join(lab.folder, "box.toml")
          writeFileSync(scriptFile, script)
          writeFileSync(copy, testSettings())
          return run("run", "--config", copy)
        },
      }
    },
  }
}
