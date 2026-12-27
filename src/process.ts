import { execFile } from "node:child_process"
import { resolve } from "node:path"

import type { Output } from "./types.ts"

const TIMEOUT_MS = 45_000

/** A bare name comes from `PATH`. Anything else is a path from the current folder. */
export const programAt = (program: string) => (program.includes("/") ? resolve(program) : program)

export function execute(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  timeout = TIMEOUT_MS
): Promise<Output> {
  return new Promise((done) => {
    execFile(
      file,
      args,
      { ...options, timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exit = !error
          ? "0"
          : error.killed
            ? `stopped after ${timeout / 1000} seconds`
            : String(error.code ?? error.signal)
        done({ stdout, stderr: stderr || (error?.message ?? ""), exit })
      }
    )
  })
}
