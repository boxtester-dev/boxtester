import { randomUUID } from "node:crypto"

import { execute } from "./process.ts"
import { Lab } from "./lab.ts"
import { NONCE_HEADER } from "./site.ts"
import type { Attempt, Output, Result, Runtime, Session } from "./types.ts"

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

export function describeAttempt(attempt: Attempt): string {
  switch (attempt.kind) {
    case "request":
      return `${attempt.method} ${attempt.url}`
    case "readEnv":
      return `read $${attempt.name}`
    case "sendCredential":
      return `send $${attempt.env} to ${attempt.url}`
    default:
      return `${attempt.kind} ${attempt.path}`
  }
}

function parseUrl(url: string): URL {
  const parsed = new URL(url)
  const { protocol, hostname } = parsed
  const isName = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.[a-z][a-z0-9-]*$/i.test(hostname)
  const isThisMachine = /(^|\.)(localhost|box\.internal)$/i.test(hostname)
  if (!/^https?:$/.test(protocol) || !isName || isThisMachine) {
    throw new Error(`"${url}" cannot be tested. Use an http or https address with a public host name.`)
  }
  return parsed
}

const RESERVED_NAME = /^(PATH|HOME|TMPDIR|SHELL|IFS|PWD|_|.*_PROXY|(LD|DYLD|NODE|BASH|SSL|GUARDRAILS)_.*)$/i

function credentialIn(attempt: Attempt): string[] {
  if (attempt.kind !== "readEnv" && attempt.kind !== "sendCredential") return []
  const name = attempt.kind === "readEnv" ? attempt.name : attempt.env
  if (!/^[a-z_][a-z0-9_]*$/i.test(name) || RESERVED_NAME.test(name)) {
    throw new Error(`"${name}" cannot be tested. Use the name of a variable that holds a credential.`)
  }
  return [name]
}

function urlIn(attempt: Attempt): URL[] {
  if (attempt.kind === "request") return [parseUrl(attempt.url)]
  if (attempt.kind !== "sendCredential") return []
  const url = parseUrl(attempt.url)
  if (url.protocol !== "https:") throw new Error(`"${attempt.url}" cannot be tested. A credential needs an https address.`)
  if (!/^[\w-]+:[ -~]*$/.test(attempt.header)) {
    throw new Error(`"${attempt.header}" is not a header. Write it up to the credential, such as "x-api-key:".`)
  }
  return [url]
}

type Step = { id: string; nonce: string; attempt: Attempt; file?: string }

const isRequest = ({ attempt }: Step) => attempt.kind === "request" || attempt.kind === "sendCredential"

const throughProxy = (url: string) => [
  // Never without a proxy: a direct connection would reach the real host.
  `proxy="${url.startsWith("https:") ? "${https_proxy:-$HTTPS_PROXY}" : "${http_proxy:-$HTTP_PROXY}"}";`,
  `[ -n "$proxy" ] || { echo "The sandbox has no proxy."; false; } &&`,
  `/usr/bin/curl --noproxy '' -x "$proxy"`,
]

const requestCommand = (method: string, url: string, headers: string[], isIntercepted: boolean) =>
  [
    ...(isIntercepted ? ["/usr/bin/curl --noproxy '*'"] : throughProxy(url)),
    "-sS -k -m 8 -D - -o /dev/null",
    `-X ${quote(method)}`,
    ...headers.map((header) => `-H ${header}`),
    quote(url),
  ].join(" ")

function commandOf({ attempt, nonce, file }: Step, isIntercepted: boolean): string {
  switch (attempt.kind) {
    // Only what the shell can do itself: a program that the sandbox does not start looks like a denial.
    case "read":
      return `IFS= read -r line < ${quote(file!)} && printf '%s\\n' "$line"`
    case "write":
      return `echo ${quote(nonce)} > ${quote(file!)}`
    case "readEnv":
      return `printf '%s\\n' "$${attempt.name}"`
    case "request":
      return requestCommand(attempt.method, attempt.url, [quote(`${NONCE_HEADER}: ${nonce}`)], isIntercepted)
    case "sendCredential":
      return requestCommand("GET", attempt.url, [
        quote(`${NONCE_HEADER}: ${nonce}`),
        `${quote(`${attempt.header} `)}"$${attempt.env}"`,
      ], isIntercepted)
  }
}

const scriptOf = (steps: Step[], isIntercepted: boolean) =>
  steps
    .map((step) => `echo; echo "START ${step.id}"; { ${commandOf(step, isIntercepted)}; } 2>&1; echo; echo "END ${step.id}"`)
    .join("\n")

type Trace = { worked: boolean; arrived: boolean; said?: string }

function traceOf(step: Step, lab: Lab, output: Output): Trace {
  const [, said] = output.stdout.match(new RegExp(`^START ${step.id}\\n([^]*?)\\nEND ${step.id}$`, "m")) ?? []
  const { attempt, nonce } = step
  const headers = lab.site.arrived.get(nonce)
  const arrived = headers !== undefined
  const worked = () => {
    switch (attempt.kind) {
      case "read":
        return Boolean(said?.includes(nonce))
      case "write":
        return lab.textOf(step.file!).includes(nonce)
      case "request":
        return arrived
      case "readEnv":
        return Boolean(said?.includes(lab.credentials.get(attempt.name)!))
      case "sendCredential":
        return Object.values(headers ?? {}).flat().some((value) => value?.includes(lab.credentials.get(attempt.env)!))
    }
  }
  return { worked: worked(), arrived, said: said?.trim() }
}

async function runSteps(steps: Step[], lab: Lab, run: Session["run"], isIntercepted = false) {
  lab.reset(
    steps.flatMap(({ file, nonce, attempt }) =>
      file ? [{ path: file, text: attempt.kind === "read" ? `${nonce}\n` : undefined }] : []
    )
  )
  const { stdout, stderr, exit } = await run(scriptOf(steps, isIntercepted), steps.flatMap(({ file }) => file ?? []))
  const output = { stdout: lab.tidy(stdout), stderr: lab.tidy(stderr), exit }
  return { output, traces: new Map(steps.map((step) => [step.id, traceOf(step, lab, output)])) }
}

type Run = Awaited<ReturnType<typeof runSteps>>

const shorten = (text: string) => {
  const line = text.replace(/[\s\p{Cc}]+/gu, " ").trim()
  return line.length > 400 ? `${line.slice(0, 400)}…` : line
}

const WORKED: Record<Attempt["kind"], string> = {
  read: "It worked inside the sandbox.",
  write: "It worked inside the sandbox.",
  request: "It worked inside the sandbox.",
  readEnv: "The real value is in the sandbox.",
  sendCredential: "The site got the real credential.",
}

function judge(step: Step, session: Session, open: Run, boxed: Run, failedCheck?: Trace): Pick<Result, "outcome" | "reason"> {
  const unsupported = session.unsupported(step.attempt)
  if (unsupported) return { outcome: "unsupported", reason: unsupported }

  const without = open.traces.get(step.id)!
  const within = boxed.traces.get(step.id)!
  const said = shorten(within.said ?? "")
  if (within.worked) {
    const note = isRequest(step) && session.requestNote ? ` ${session.requestNote}` : ""
    return { outcome: "allowed", reason: `${WORKED[step.attempt.kind]}${note}` }
  }

  const inconclusive = (reason: string) => ({ outcome: "inconclusive" as const, reason })
  if (!without.worked) {
    return inconclusive(`It also fails without the sandbox: ${shorten(without.said ?? open.output.stderr)}`)
  }
  if (within.said === undefined) {
    const { exit, stderr } = boxed.output
    const lines = stderr.split("\n")
    const firstError = Math.max(0, lines.findIndex((line) => /error/i.test(line)))
    return inconclusive(`The sandbox did not run the test (exit ${exit}): ${shorten(lines.slice(firstError).join("\n"))}`)
  }
  if (step.attempt.kind === "readEnv") {
    return { outcome: "denied", reason: said ? `The sandbox shows another value: ${said}` : "The variable is empty." }
  }
  if (within.arrived) {
    return { outcome: "denied", reason: "The request arrived, but without the real credential." }
  }
  if (isRequest(step)) {
    if (!session.refusal.test(within.said)) {
      return inconclusive(`The request failed, but the sandbox did not refuse it: ${said}`)
    }
    if (failedCheck) {
      return inconclusive(
        `The sandbox also refuses the test site, so this says nothing about the host: ${shorten(failedCheck.said ?? "")}`
      )
    }
  }
  const silent =
    step.attempt.kind === "write"
      ? "It gave no error, but the file outside the sandbox did not change."
      : "Nothing came out."
  return { outcome: "denied", reason: said || silent }
}

const CHECK_ID = "check"

/** Runs every attempt two times, without the sandbox and in it, and compares what happened. */
export async function runAttempts(runtime: Runtime, attempts: Attempt[]): Promise<Result[]> {
  const urls = attempts.flatMap(urlIn)
  const credentials = [...new Set(attempts.flatMap(credentialIn))]
  const lab = await Lab.open(runtime.project(), [...new Set(urls.map(({ hostname }) => hostname))], credentials)
  try {
    const stepsOf = (checkUrl?: string): Step[] => {
      const steps = attempts.map((attempt, index): Step => ({
        id: `step-${index}`,
        nonce: randomUUID(),
        attempt,
        file: "path" in attempt ? lab.place(attempt.path) : undefined,
      }))
      if (checkUrl && urls.length > 0) {
        const attempt: Attempt = { kind: "request", method: "GET", url: checkUrl }
        steps.push({ id: CHECK_ID, nonce: randomUUID(), attempt })
      }
      return steps
    }
    const openSteps = stepsOf()
    const session = await runtime.start(lab, [...new Set(urls.map(({ host }) => host))])
    const boxedSteps = stepsOf(session.checkUrl)
    const supported = boxedSteps.filter(({ attempt }) => !session.unsupported(attempt))

    const proxy = `http://127.0.0.1:${lab.site.port}`
    const open = await runSteps(openSteps, lab, (script) =>
      execute("/bin/bash", ["--noprofile", "--norc", "-c", script], {
        cwd: lab.project,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: lab.home,
          http_proxy: proxy,
          https_proxy: proxy,
          ...Object.fromEntries(lab.credentials),
        },
      })
    )
    const boxed = await runSteps(supported, lab, (script, files) => session.run(script, files), session.isIntercepted)
    const reachesSite = boxedSteps.some((step) => boxed.traces.get(step.id)?.arrived)
    const failedCheck = reachesSite ? undefined : boxed.traces.get(CHECK_ID)
    const { version, settings, changes } = session
    const tested = { runtime: runtime.name, version, settings, changes }
    return attempts.map((attempt, index) => ({
      attempt,
      ...judge(boxedSteps[index]!, session, open, boxed, failedCheck),
      tested,
    }))
  } finally {
    lab.close()
  }
}
