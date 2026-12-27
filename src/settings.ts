import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute, relative } from "node:path"

import type { SettingsFile } from "./types.ts"

function shortPath(file: string): string {
  const inside = (folder: string) => {
    const path = relative(folder, file)
    return path.startsWith("..") || isAbsolute(path) ? undefined : path
  }
  const inHome = inside(homedir())
  return inside(process.cwd()) ?? (inHome ? `~/${inHome}` : file)
}

/** The same hash as `shasum -a 256` gives for the file. */
export const settingsFile = (file: string, text: string): SettingsFile => ({
  file: shortPath(file),
  sha256: createHash("sha256").update(text).digest("hex"),
})
