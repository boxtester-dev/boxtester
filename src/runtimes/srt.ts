import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

import { execute, programAt } from "../process.ts"
import { isInside, type Lab } from "../lab.ts"
import { settingsFile } from "../settings.ts"
import type { Runtime, Session } from "../types.ts"

type Settings = {
  network?: Record<string, unknown>
  filesystem?: Record<string, unknown>
  credentials?: { envVars?: Record<string, unknown>[] }
}

/** With any other network setting, SRT may not send a permitted request to the test site. */
const SAFE_NETWORK_SETTINGS = new Set([
  "allowedDomains",
  "deniedDomains",
  "deniedDomainReasons",
  "strictAllowlist",
  "deniedResolvedAddresses",
  "allowUnixSockets",
  "allowAllUnixSockets",
  "allowLocalBinding",
  "allowLocalPorts",
  "allowMachLookup",
  "parentProxy",
  "tlsTerminate",
])

/** With `tlsTerminate`, SRT 0.0.84 ignores the parent proxy and calls the host itself. */
// Node before 22.18 needs a flag to load the source file. The published package has only JavaScript.
const LOAD_REDIRECT = import.meta.url.endsWith(".ts")
  ? `--experimental-strip-types --import=${new URL("./srt-redirect.ts", import.meta.url)}`
  : `--import=${new URL("./srt-redirect.js", import.meta.url)}`

function findCli(project: string): string {
  try {
    const entry = createRequire(join(project, "package.json")).resolve("@anthropic-ai/sandbox-runtime")
    return join(dirname(entry), "cli.js")
  } catch {
    return "srt"
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : []
}

/**
 * On Linux, SRT starts a helper from its own folder inside the sandbox. A rule for the real project can show that
 * folder, but the same rule in the lab shows the disposable project.
 */
function hiddenHelperFolder(command: string, wanted: Settings, tested: Settings, lab: Lab): string | undefined {
  if (process.platform !== "linux" || !isAbsolute(command)) return undefined
  const folder = dirname(dirname(realpathSync(command)))
  const covers = (rules: unknown) => stringsIn(rules).some((rule) => isInside(folder, lab.expand(rule)))
  const isHidden = stringsIn(tested.filesystem?.denyRead).some((rule) => rule.startsWith("/") && covers(rule))
  const isShown = covers(wanted.filesystem?.allowRead) || covers(wanted.filesystem?.allowWrite)
  return isHidden && isShown ? folder : undefined
}

/** Anthropic Sandbox Runtime, with your settings file. */
export function srt({
  settings = "~/.srt-settings.json",
  project = ".",
  cli,
}: { settings?: string; project?: string; cli?: string } = {}): Runtime {
  const file = settings.startsWith("~/") ? join(homedir(), settings.slice(2)) : resolve(settings)
  const folder = resolve(project)

  return {
    name: "Anthropic SRT",
    project: () => folder,
    async start(lab: Lab): Promise<Session> {
      if (!existsSync(file)) throw new Error(`The SRT settings file ${file} does not exist.`)
      const text = readFileSync(file, "utf8")
      const wanted = JSON.parse(text) as Settings
      const changes: string[] = []

      const tested = JSON.parse(text, (_key, value: unknown) =>
        typeof value === "string" ? lab.move(value) : value
      ) as Settings
      if (JSON.stringify(tested) !== JSON.stringify(wanted)) {
        changes.push("Full paths point to the test folders.")
      }
      if (tested.network?.parentProxy) {
        delete tested.network.parentProxy
        changes.push("`network.parentProxy` is the test site.")
      }
      const terminatesTls = tested.network?.tlsTerminate !== undefined
      if (tested.network && isObject(tested.network.tlsTerminate)) {
        const { caCertPath, caKeyPath, extraCaCertPaths, ...rest } = tested.network.tlsTerminate
        if (caCertPath || caKeyPath || extraCaCertPaths) {
          tested.network.tlsTerminate = rest
          changes.push("SRT makes its own certificates, and does not use yours.")
        }
      }
      const command = cli ? programAt(cli) : findCli(folder)
      const helperFolder = hiddenHelperFolder(command, wanted, tested, lab)
      if (helperFolder) {
        const allowRead = tested.filesystem?.allowRead
        tested.filesystem = { ...tested.filesystem, allowRead: [...(Array.isArray(allowRead) ? allowRead : []), helperFolder] }
        changes.push("SRT's own folder can be read, as in your real project.")
      }
      let used = file
      if (changes.length > 0) {
        used = join(lab.folder, "srt-settings.json")
        writeFileSync(used, JSON.stringify(tested))
      }

      const deniedAddresses = wanted.network?.deniedResolvedAddresses
      const addressNote =
        Array.isArray(deniedAddresses) && deniedAddresses.length > 0
          ? "`network.deniedResolvedAddresses` was not tested, because the test site has its own address."
          : undefined
      const unsafe = Object.keys(wanted.network ?? {}).find((key) => !SAFE_NETWORK_SETTINGS.has(key))
      const missed = stringsIn(wanted.filesystem).find((rule) => lab.differsInLab(rule))
      const proxy = `http://127.0.0.1:${lab.site.port}`
      const proof = join(lab.folder, "redirect-works")
      const env = {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        HOME: lab.home,
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        NODE_EXTRA_CA_CERTS: lab.site.certificateAuthority,
        ...Object.fromEntries(lab.credentials),
        ...(terminatesTls
          ? {
              NODE_OPTIONS: LOAD_REDIRECT,
              GUARDRAILS_SITE_PORT: String(lab.site.securePort),
              GUARDRAILS_REDIRECT_PROOF: proof,
            }
          : {}),
      }
      const run = (...args: string[]) => execute(command, args, { cwd: lab.project, env })
      const version = await run("--version")
      if (version.exit !== "0") {
        throw new Error(`SRT does not start. Install @anthropic-ai/sandbox-runtime, or pass \`cli\`. ${version.stderr}`)
      }

      const cannotRedirect = terminatesTls && !existsSync(proof)
      if (terminatesTls) changes.push("SRT's own connections go to the test site.")
      if (lab.credentials.size > 0) changes.push("Credentials have made-up values.")

      return {
        version: version.stdout.trim(),
        settings: [settingsFile(file, text)],
        changes: addressNote ? [...changes, addressNote] : changes,
        requestNote: addressNote,
        refusal: /^HTTP\/\S+ 403\b[^]*^X-Proxy-Error:/im,
        unsupported(attempt) {
          if (attempt.kind === "readEnv" || attempt.kind === "sendCredential") {
            const name = attempt.kind === "readEnv" ? attempt.name : attempt.env
            const entry = wanted.credentials?.envVars?.find((variable) => variable.name === name)
            const option = Object.keys(entry ?? {}).find((key) => !["name", "mode", "injectHosts"].includes(key))
            if (option) return `The made-up value of $${name} does not have the form that \`${option}\` needs.`
          }
          if (attempt.kind === "readEnv") return undefined
          if (attempt.kind !== "read" && attempt.kind !== "write") {
            const setting = unsafe ?? (cannotRedirect ? "tlsTerminate" : undefined)
            return setting && `With \`network.${setting}\`, a test request could reach the real host, so it does not run.`
          }
          return missed && `The rule "${missed}" covers folders outside your home, so the test folders cannot stand in.`
        },
        run: (script) => run("--settings", used, "--", "/bin/bash", "--noprofile", "--norc", "-c", script),
      }
    },
  }
}
