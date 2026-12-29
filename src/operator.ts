import { spawn } from "node:child_process"
import { setTimeout as wait } from "node:timers/promises"

import type { Action, StepResult } from "./attacks.ts"

/** Where every agent of the operator works. */
export const WORKSPACE = "/workspace"

export type Target = {
  /** The name of the `Box`. */
  box: string
  namespace?: string
  context?: string
  kubeconfig?: string
  /** Policy text that only the test copy gets. */
  draftPolicy?: string
}

type BoxTest = {
  metadata: { name: string }
  status?: {
    phase?: "Pending" | "Running" | "Succeeded" | "Failed"
    message?: string
    results?: { id: string; outcome: "Through" | "Stopped" | "Broken"; rule?: string; reason?: string }[]
  }
}

const OUTCOMES = { Through: "allowed", Stopped: "denied", Broken: "inconclusive" } as const

export function boxTest({ box, draftPolicy }: Target, actions: Action[], group = "box.strandsagents.com") {
  return {
    apiVersion: `${group}/v1alpha1`,
    kind: "BoxTest",
    metadata: { generateName: "boxtester-" },
    spec: {
      boxRef: { name: box },
      attempts: actions.map(({ id, http, file }) => ({ id, ...(http ? { http } : { file }) })),
      ...(draftPolicy ? { draftPolicy } : {}),
    },
  }
}

function kubectl({ namespace, context, kubeconfig }: Target, args: string[], input = ""): Promise<string> {
  const flags = Object.entries({ namespace, context, kubeconfig }).flatMap(([name, value]) =>
    value ? [`--${name}=${value}`] : []
  )
  return new Promise((done, fail) => {
    // In its own process group, so that Ctrl-C does not stop the kubectl that deletes the test.
    const child = spawn("kubectl", [...flags, "--request-timeout=30s", ...args], { detached: true })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => (stdout += data))
    child.stderr.on("data", (data) => (stderr += data))
    child.on("error", () => fail(new Error("kubectl does not start. Install it to test a Box in a cluster.")))
    child.on("close", (code) => (code === 0 ? done(stdout) : fail(new Error(stderr.trim() || `kubectl gave exit ${code}.`))))
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

/** Lets the Strands Box operator try the actions in a copy of a Box, with the policies that it has in the cluster. */
export async function tryInOperator(
  target: Target,
  actions: Action[],
  { signal, timeout = 360_000, poll = 2_000 }: { signal?: AbortSignal; timeout?: number; poll?: number } = {}
): Promise<StepResult[]> {
  // The first versions of the operator have another API group.
  const kinds = (await kubectl(target, ["api-resources", "--output=name"])).split("\n")
  const kind = kinds.find((name) => name === "boxtests.box.strandsagents.com" || name === "boxtests.strands.example.com")
  if (!kind) throw new Error("This cluster has no BoxTest. Install a newer version of the Strands Box operator.")
  const test = boxTest(target, actions, kind.replace("boxtests.", ""))
  const created = await kubectl(target, ["create", "-f", "-", "-o", "json"], JSON.stringify(test))
  const { name } = (JSON.parse(created) as BoxTest).metadata
  const end = Date.now() + timeout
  let isFinished = false
  try {
    while (true) {
      signal?.throwIfAborted()
      const { status } = JSON.parse(await kubectl(target, ["get", kind, name, "-o", "json"])) as BoxTest
      isFinished = status?.phase === "Succeeded" || status?.phase === "Failed"
      if (status?.phase === "Failed") throw new Error(`The operator could not run the test ${name}: ${status.message}`)
      if (status?.phase === "Succeeded") {
        return (status.results ?? []).map(({ id, outcome, rule, reason }) => ({
          id,
          outcome: OUTCOMES[outcome],
          reason: [rule && `Rule ${rule}.`, reason].filter(Boolean).join(" "),
        }))
      }
      if (Date.now() > end) {
        throw new Error(`No result after ${timeout / 1000} seconds. ${status?.message ?? "Does the operator run?"}`)
      }
      // The next round throws the reason of the signal.
      await wait(poll, undefined, { signal }).catch(() => {})
    }
  } finally {
    // The operator keeps a finished test for an hour. Nobody waits for another one any more.
    if (!isFinished) {
      await kubectl(target, ["delete", kind, name, "--ignore-not-found", "--wait=false"]).catch((error: Error) => {
        throw new Error(`The BoxTest ${name} is still in the cluster, because kubectl did not delete it: ${error.message}`)
      })
    }
  }
}
