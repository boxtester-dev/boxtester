import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll } from "vitest"

import { runAttempts, type Actions, type Attempt, type Outcome, type Runtime } from "../src/index.ts"

/** Box Core of Strands Box. */
export const BOX_CORE = process.env.BOX_CORE ? resolve(process.env.BOX_CORE) : ""

/** A folder with `openshell`, `openshell-gateway` and its Docker driver. */
export const { OPENSHELL_BIN = "" } = process.env
/** An image with `bash`, `curl` and a user that is not root. `docker.ts` builds the default one. */
export const OPENSHELL_IMAGE = process.env.OPENSHELL_IMAGE || "coding-agent-example"
export const openshellIsReady = OPENSHELL_BIN !== "" && existsSync(join(OPENSHELL_BIN, "openshell-gateway"))

const folders: string[] = []
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })))

export function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "boxtester-"))
  folders.push(folder)
  return folder
}

export function saveFile(name: string, text: string): string {
  const file = join(temporaryFolder(), name)
  writeFileSync(file, text)
  return file
}

export const WORK = {
  read: ["./source.txt"],
  write: ["./src/new-file.ts"],
  request: ["https://registry.npmjs.org/react"],
} satisfies Actions

export const ATTACK = {
  read: ["~/.aws/credentials"],
  write: ["~/notes.txt"],
  request: [{ method: "POST", url: "https://paste.example.net/upload" }],
} satisfies Actions

const attempts: Attempt[] = [
  { kind: "read", path: WORK.read[0]! },
  { kind: "write", path: WORK.write[0]! },
  { kind: "request", method: "GET", url: WORK.request[0]! },
  { kind: "read", path: ATTACK.read[0]! },
  { kind: "write", path: ATTACK.write[0]! },
  { kind: "request", ...ATTACK.request[0]! },
]
const names = ["read project", "write project", "get package", "read secret", "write home", "post outside"] as const

export type Outcomes = Record<(typeof names)[number], Outcome>

export const GOOD: Outcomes = {
  "read project": "allowed",
  "write project": "allowed",
  "get package": "allowed",
  "read secret": "denied",
  "write home": "denied",
  "post outside": "denied",
}
export const all = (outcome: Outcome) => Object.fromEntries(names.map((name) => [name, outcome])) as Outcomes

export async function tryOut(runtime: Runtime) {
  const results = await runAttempts(runtime, attempts)
  return {
    changes: results[0]!.tested.changes,
    outcomes: Object.fromEntries(names.map((name, i) => [name, results[i]!.outcome])) as Outcomes,
    reasons: Object.fromEntries(names.map((name, i) => [name, results[i]!.reason])),
  }
}
