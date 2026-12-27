import { execFileSync } from "node:child_process"

const LABEL = '{{.Label "openshell.ai/sandbox-namespace"}}'

const dockerLines = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).split("\n")

export function setup() {
  if (!process.env.OPENSHELL_BIN) return
  execFileSync("docker", ["build", "--quiet", "--tag", "coding-agent-example", "examples/coding-agent/openshell"])
}

export function teardown() {
  if (!process.env.OPENSHELL_BIN) return
  const left = [
    ...dockerLines("image", "ls", "--format", "{{.Repository}}"),
    ...dockerLines("ps", "--all", "--format", LABEL),
  ].filter((name) => name.startsWith("boxtester-"))
  if (left.length > 0) throw new Error(`The tests left these images or containers: ${left.join(", ")}`)
}
