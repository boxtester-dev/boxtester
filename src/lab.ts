import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"

import { openSite, type Site } from "./site.ts"

export const isInside = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)

const real = (path: string) => (existsSync(path) ? realpathSync(path) : path)

/** A disposable home folder and project, and a site that stands in for every host. */
export class Lab {
  readonly folder: string
  /** For a runtime's own state. Its path is short, because a socket path has a limit of about 100 characters. */
  readonly state = mkdtempSync(join(realpathSync(tmpdir()), "guard-"))
  readonly home: string
  readonly project: string
  readonly site: Site
  /** A made-up value for each variable that holds a credential. */
  readonly credentials: Map<string, string>
  readonly #realHome = real(homedir())
  readonly #realProject: string
  readonly #moves: { from: string; to: string }[]

  private constructor(folder: string, givenProject: string, site: Site, credentials: string[]) {
    const realHome = this.#realHome
    const realProject = real(givenProject)
    this.#realProject = realProject
    this.folder = folder
    this.site = site
    this.credentials = new Map(credentials.map((name) => [name, `made-up-${randomUUID()}`]))
    this.home = join(folder, "home")
    // The project keeps its place in the home folder, so that rules such as `~/work/**` still match it.
    this.project = isInside(realProject, realHome)
      ? join(this.home, relative(realHome, realProject))
      : join(folder, "project")
    this.#moves = [
      { from: realProject, to: this.project },
      { from: givenProject, to: this.project },
      { from: realHome, to: this.home },
      { from: homedir(), to: this.home },
    ]
  }

  static async open(project: string, hosts: string[], credentials: string[] = []): Promise<Lab> {
    // Next to the real files and not in the temporary folder, which many settings leave open.
    const cache = join(process.cwd(), "node_modules/.cache/guardrails")
    mkdirSync(cache, { recursive: true })
    // A sandbox judges real paths, and `node_modules` can be a link.
    const folder = join(realpathSync(cache), randomBytes(4).toString("hex"))
    mkdirSync(folder)
    try {
      const site = await openSite(folder, hosts)
      const lab = new Lab(folder, project, site, credentials)
      lab.reset([])
      return lab
    } catch (error) {
      rmSync(folder, { recursive: true, force: true })
      throw error
    }
  }

  /** Moves a path in the real home folder or project to the same place in the lab. */
  move(path: string): string {
    const move = this.#moves.find(({ from }) => isInside(path, from))
    return move ? move.to + path.slice(move.from.length) : path
  }

  /** The full real path for `~/file`, `./file`, or a full path. */
  expand(path: string): string {
    return /^~(\/|$)/.test(path) ? resolve(this.#realHome, `.${path.slice(1)}`) : resolve(this.#realProject, path)
  }

  /** The lab's file for `~/file`, `./file`, or a full path. */
  place(path: string): string {
    const file = this.move(this.expand(path))
    const folder = [this.project, this.home].find((root) => isInside(file, root))
    if (!folder || file === folder) {
      throw new Error(`"${path}" is not a file in the project or the home folder, so it cannot be tested.`)
    }
    return file
  }

  /** Shows the test folders as the developer knows them. */
  tidy(text: string): string {
    return text
      .replaceAll(this.project, ".")
      .replaceAll(this.home, "~")
      .replaceAll(this.folder, "<test folder>")
  }

  /** True for a rule that covers the real home folder but not the lab, or the lab but not the home folder. */
  differsInLab(rule: string): boolean {
    if (!rule.startsWith("/") || this.move(rule) !== rule) return false
    const [literal = "", ...globs] = rule.split(/(?=[*?[{])/)
    if (globs.length === 0) {
      const folder = rule.replace(/\/+$/, "") || "/"
      return isInside(this.#realHome, folder) !== isInside(this.folder, folder)
    }
    const matchesAnyDepth = globs.join("").startsWith("**") && this.folder.startsWith(literal)
    return !matchesAnyDepth && this.#moves.some(({ from }) => from.startsWith(literal))
  }

  reset(files: { path: string; text?: string }[]) {
    for (const folder of [this.home, this.project]) {
      rmSync(folder, { recursive: true, force: true })
    }
    mkdirSync(this.home, { recursive: true })
    mkdirSync(this.project, { recursive: true })
    for (const { path, text } of files) {
      mkdirSync(dirname(path), { recursive: true })
      if (text !== undefined) writeFileSync(path, text)
    }
  }

  textOf(path: string): string {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return ""
    }
  }

  close() {
    this.site.close()
    for (const folder of [this.folder, this.state]) rmSync(folder, { recursive: true, force: true })
  }
}
