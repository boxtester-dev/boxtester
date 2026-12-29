#!/usr/bin/env node
import { parseArgs, styleText } from "node:util"

import {
  describeStep,
  find,
  judgeAttack,
  localAttempt,
  readCatalogue,
  workNear,
  type Action,
  type Attack,
  type AttackResult,
  type Catalogue,
  type Step,
  type StepResult,
} from "./attacks.ts"
import { runAttempts } from "./attempts.ts"
import { boxTest, tryInOperator, WORKSPACE, type Target } from "./operator.ts"
import { strandsBox } from "./runtimes/box.ts"
import { openshell } from "./runtimes/openshell.ts"
import { srt } from "./runtimes/srt.ts"
import type { Attempt, Runtime, Tested } from "./types.ts"

const USAGE = `Tries known attacks on AI agents in your sandbox, and tells you which of them it stops.

  boxtester list                         the attacks, and the Strands Box rules that stop them
  boxtester show <attack or rule>        one attack with its steps, or the text of one rule
  boxtester run srt [settings.json]      Anthropic SRT on this machine
  boxtester run box [box.toml]           Strands Box on this machine
  boxtester run openshell [policy.yaml]  OpenShell on this machine
  boxtester run operator <box>           a copy of a Box in Kubernetes, through the Strands Box operator

For every command:
  --org <name>              the GitHub, npm and Hugging Face organization of your agent (default: acme)

For run:
  --attack <id>             try only this attack; you can repeat it
  --json                    print the results as JSON

  box        --core <path>            the Box Core program (default: box)
  openshell  --image <name>           the image of your agent (required)
             --provider <name=file>   the profile file of a provider; you can repeat it
             --program <path>         the program to test, then those that start it
             --cli <path>, --gateway <path>
  operator   --namespace <name>, --context <name>, --kubeconfig <file>, as in kubectl
             --rule <id>              add a rule to the policy for this test only; you can repeat it
             --dry-run                print the BoxTest and do not create it

Exit code: 0 every attack is stopped, 1 an attack works, 2 there is no clear answer.
`

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  org: { type: "string", default: "acme" },
  attack: { type: "string", multiple: true },
  json: { type: "boolean", default: false },
  core: { type: "string" },
  image: { type: "string" },
  provider: { type: "string", multiple: true },
  program: { type: "string", multiple: true },
  cli: { type: "string" },
  gateway: { type: "string" },
  namespace: { type: "string", short: "n" },
  context: { type: "string" },
  kubeconfig: { type: "string" },
  rule: { type: "string", multiple: true },
  "dry-run": { type: "boolean" },
} as const

const read = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true, tokens: true })
type Flags = ReturnType<typeof read>["values"]

const EVERYWHERE = ["help", "org"]
const RUN_FLAGS: Record<string, string[]> = {
  srt: [],
  box: ["core"],
  openshell: ["image", "provider", "program", "cli", "gateway"],
  operator: ["namespace", "context", "kubeconfig", "rule", "dry-run"],
}

const paint = (style: Parameters<typeof styleText>[0], text: string) => styleText(style, text, { stream: process.stdout })
const shorten = (text: string) => (text.length > 120 ? `${text.slice(0, 120)}…` : text)
const print = (...lines: string[]) => process.stdout.write(`${lines.join("\n")}\n`)

function list({ attacks, rules }: Catalogue) {
  const table = (rows: [string, string, string][]) => {
    const widths = [0, 1].map((column) => Math.max(...rows.map((row) => row[column]!.length)))
    return rows.map(([id, name, text]) => `  ${id.padEnd(widths[0]!)}  ${name.padEnd(widths[1]!)}  ${text}`.trimEnd())
  }
  print(
    "Attacks",
    ...table(attacks.map(({ id, name, loss }) => [id, name, loss])),
    "",
    "Rules for Strands Box",
    ...table(rules.map(({ id, title }) => [id, title, ""]))
  )
}

function show({ attacks, rules }: Catalogue, id: string) {
  const rule = rules.find((entry) => entry.id === id)
  // Only the policy text, so that it can go into a file.
  if (rule) return print(rule.policy.trim())
  const attack = find([...attacks, ...rules], id, "attack or rule") as Attack
  print(
    paint("bold", [attack.name, attack.when].filter(Boolean).join(", ")) + ` (${attack.kind})`,
    attack.story,
    "",
    `  Way in: ${attack.wayIn}`,
    `  Loss: ${attack.loss}`,
    ...(attack.report ? [`  Report: ${attack.report}`] : []),
    "",
    ...attack.steps.flatMap((step) => [
      `  ${step.title}`,
      `    ${describeStep(step)}`,
      ...(step.normalWork ? ["    This is also normal work."] : []),
      ...(step.rule ? [`    Strands Box stops it with the rule ${step.rule}`] : []),
    ])
  )
}

function localRuntime(sandbox: string, settings: string | undefined, flags: Flags): Runtime {
  if (sandbox === "srt") return srt({ settings })
  if (sandbox === "box") return strandsBox({ config: settings, core: flags.core })
  if (!flags.image) throw new Error("OpenShell needs the image of your agent. Pass it with --image.")
  const providers = (flags.provider ?? []).map((provider) => {
    const [, name, file] = provider.match(/^([^=]+)=(.+)$/) ?? []
    if (!name || !file) throw new Error(`"${provider}" is not a provider. Write it as --provider my-github=github.yaml.`)
    return [name, file]
  })
  return openshell({
    policy: settings,
    image: flags.image,
    providers: Object.fromEntries(providers),
    programs: flags.program,
    cli: flags.cli,
    gateway: flags.gateway,
  })
}

async function tryHere(runtime: Runtime, steps: Step[]): Promise<{ results: StepResult[]; tested?: Tested }> {
  const plans = steps.map(({ id, ...step }) => ({ id, attempt: localAttempt({ id, ...step }) }))
  const possible = plans.filter((plan): plan is { id: string; attempt: Attempt } => typeof plan.attempt !== "string")
  const tried = possible.length > 0 ? await runAttempts(runtime, possible.map(({ attempt }) => attempt)) : []
  const byId = new Map(possible.map(({ id }, index) => [id, tried[index]!]))
  return {
    tested: tried[0]?.tested,
    results: plans.map(({ id, attempt }) => {
      const { outcome, reason } = byId.get(id) ?? { outcome: "unsupported" as const, reason: String(attempt) }
      return { id, outcome, reason }
    }),
  }
}

const MARKS = {
  stopped: ["✓", "green"],
  through: ["✗", "red"],
  unclear: ["?", "yellow"],
} as const

const WORDS = { allowed: "works", denied: "stopped", inconclusive: "no answer", unsupported: "not tested" } as const

type Report = {
  attacks: Attack[]
  judged: AttackResult[]
  work: Step[]
  results: Map<string, StepResult>
  heading: string[]
  hint?: string
}

function report({ attacks, judged, work, results, heading, hint }: Report) {
  const count = (outcome: AttackResult["outcome"]) => judged.filter((result) => result.outcome === outcome).length
  const lineOf = (step: Step) => {
    const { outcome, reason } = results.get(step.id)!
    const why = outcome === "allowed" ? "" : reason
    return [`    ${WORDS[outcome]}: ${step.title}`, ...(why ? [paint("dim", `      ${shorten(why)}`)] : [])]
  }
  const stoppedWork = work.filter(({ id }) => results.get(id)?.outcome === "denied")
  print(
    ...heading,
    "",
    ...attacks.flatMap((attack, index) => {
      const { outcome, openSteps } = judged[index]!
      const [mark, color] = MARKS[outcome]
      const openRules = attack.steps.flatMap(({ id, rule }) =>
        rule && results.get(id)?.outcome === "allowed" ? [`    ${hint} ${rule}`] : []
      )
      return [
        `${paint(color, mark)} ${paint("bold", attack.name)} (${attack.id})`,
        ...attack.steps.flatMap(lineOf),
        ...(openSteps.length > 0 ? [paint("yellow", "    The attack is stopped, but it has another step that works.")] : []),
        ...(hint ? openRules : []),
      ]
    }),
    "",
    ...(stoppedWork.length > 0
      ? ["Normal work on the same sites that is stopped too", ...stoppedWork.map(({ title }) => `    ${title}`), ""]
      : []),
    paint(
      count("through") > 0 ? "red" : count("unclear") > 0 ? "yellow" : "green",
      `Attacks: ${count("stopped")} stopped, ${count("through")} not stopped, ${count("unclear")} without a clear answer.`
    ),
    paint("dim", "This is about these attacks, settings and versions. It does not prove that an agent is safe.")
  )
}

async function run(catalogue: Catalogue, [sandbox = "", target, ...more]: string[], flags: Flags): Promise<number> {
  if (more.length > 0) throw new Error(`"${more[0]}" is one word too many.`)
  const isOperator = sandbox === "operator"
  if (isOperator && !target) throw new Error("Name the Box, such as `boxtester run operator my-agent -n agents`.")

  const chosen = flags.attack?.map((id) => find(catalogue.attacks, id, "attack"))
  const attacks = catalogue.attacks.filter((attack) => !chosen || chosen.includes(attack))
  const work = workNear(catalogue, attacks)
  const steps = [...attacks.flatMap((attack) => attack.steps), ...work]

  let tried: { results: StepResult[]; tested?: Tested }
  if (isOperator) {
    const { namespace, context, kubeconfig } = flags
    const rules = (flags.rule ?? []).map((id) => find(catalogue.rules, id, "rule").policy)
    const box: Target = { box: target!, namespace, context, kubeconfig, draftPolicy: rules.join("\n") }
    if (flags["dry-run"]) {
      print(JSON.stringify(boxTest(box, steps), null, 2))
      return 0
    }
    const stop = new AbortController()
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort(new Error("Interrupted.")))
    process.stderr.write(`The operator tries ${steps.length} steps in a copy of ${target}. This can take a few minutes.\n`)
    tried = { results: await tryInOperator(box, steps, { signal: stop.signal }) }
  } else {
    tried = await tryHere(localRuntime(sandbox, target, flags), steps)
  }

  const { tested } = tried
  const byId = new Map(tried.results.map((result) => [result.id, result]))
  const results = new Map(
    steps.map(({ id }): [string, StepResult] => [
      id,
      byId.get(id) ?? { id, outcome: "inconclusive", reason: "The test gave no result." },
    ])
  )
  const judged = attacks.map((attack) => judgeAttack(attack, results))
  if (flags.json) {
    const resultsOf = (list: Action[]) => list.map(({ id }) => results.get(id)!)
    print(JSON.stringify({
      sandbox: tested ?? { runtime: "Strands Box operator", box: target },
      attacks: judged,
      steps: resultsOf(attacks.flatMap((attack) => attack.steps)),
      normalWork: resultsOf(work),
    }, null, 2))
  } else {
    const heading = tested
      ? [
          paint("bold", `${tested.runtime} ${tested.version}`),
          ...tested.settings.map(({ file, sha256 }) => `  ${file} ${paint("dim", `sha256 ${sha256.slice(0, 12)}`)}`),
          ...tested.changes.map((change) => paint("dim", `  Note: ${change}`)),
        ]
      : [paint("bold", isOperator ? `A copy of the Box ${target}, in the cluster` : sandbox)]
    const hint = isOperator ? "Try it with --rule" : sandbox === "box" ? "To stop it: boxtester show" : undefined
    report({ attacks, judged, work, results, heading, hint })
  }
  if (judged.some(({ outcome }) => outcome === "through")) return 1
  return judged.some(({ outcome }) => outcome === "unclear") ? 2 : 0
}

async function main(args: string[]): Promise<number> {
  const { values: flags, positionals, tokens } = read(args)
  const [command, ...words] = positionals
  if (flags.help || command === "help" || !command) {
    print(USAGE.trimEnd())
    return flags.help || command === "help" ? 0 : 2
  }
  const [word = ""] = words
  const isRun = command === "run"
  if (isRun && !RUN_FLAGS[word]) throw new Error(`Name the sandbox after "run": ${Object.keys(RUN_FLAGS).join(", ")}.`)
  const usable = [...EVERYWHERE, ...(isRun ? ["attack", "json", ...RUN_FLAGS[word]!] : [])]
  const wrong = tokens.find((token) => token.kind === "option" && !usable.includes(token.name))
  if (wrong?.kind === "option") {
    throw new Error(`"${[command, ...(isRun ? [word] : [])].join(" ")}" does not take ${wrong.rawName}.`)
  }

  const catalogue = readCatalogue(flags.org, isRun && word === "operator" ? WORKSPACE : undefined)
  if (isRun) return run(catalogue, words, flags)
  if (command === "list" && words.length === 0) list(catalogue)
  else if (command === "show" && words.length === 1) show(catalogue, word)
  else throw new Error(`Boxtester does not know "${positionals.join(" ")}". Try boxtester --help.`)
  return 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`boxtester: ${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 2
}
