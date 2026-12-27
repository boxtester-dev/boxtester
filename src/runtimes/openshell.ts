import { randomBytes } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, posix, resolve } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { isInside, type Lab } from "../lab.ts"
import { execute, programAt } from "../process.ts"
import { settingsFile } from "../settings.ts"
import type { Output, Runtime, Session } from "../types.ts"
import { docker, openGateway } from "./openshell-gateway.ts"
import { addRefusals, mergedRules, missesReason, readPolicy, readProfile } from "./openshell-policy.ts"

const CURL_NOTE = "The policy names the programs that may do this. The test used `curl` as one of them."

type Options = {
  /** The OpenShell policy file. */
  policy?: string
  /** The image that your agent runs in. It needs `bash` and `curl`. */
  image: string
  /** The profile file of each provider that the sandbox gets, by the name of the provider. */
  providers?: Record<string, string>
  /**
   * The full path of the program to test, and of the programs that start it. Without it, the test may use each network
   * rule, and it skips a host that is in rules for different programs.
   */
  programs?: string[]
  /** The `openshell` program. */
  cli?: string
  /** The `openshell-gateway` program. */
  gateway?: string
}

type Image = { workspace: string; home: string; owner: string; curl: string }

async function inspect(image: string, user: string | undefined): Promise<Image> {
  const found = await docker(["image", "inspect", "--format", "{{.Config.WorkingDir}}", image])
  if (found.exit !== "0") {
    throw new Error(`The image "${image}" is not on this machine. Get it with \`docker pull\` first. ${found.stderr}`)
  }
  const script = 'id -u; id -g; printf "%s\\n" "$HOME"; [ -x /usr/bin/curl ] && readlink -f /usr/bin/curl'
  const asUser = user ? ["--user", user] : []
  const probe = await docker([
    "run", "--rm", "--network", "none", "--entrypoint", "/bin/bash", ...asUser, image, "-c", script,
  ])
  const [uid, gid, home = "", curl] = probe.stdout.split("\n")
  if (probe.exit !== "0" || !curl) {
    throw new Error(`The image "${image}" needs /bin/bash and /usr/bin/curl for the tests. ${probe.stderr}`)
  }
  // The same choice as OpenShell makes.
  const workspace = posix.resolve("/", found.stdout.trim()).replace(/^\/$/, "/sandbox")
  return { workspace, home: home === "/" || !home ? workspace : home, owner: `${uid}:${gid}`, curl }
}

const failed = ({ exit }: Output) => exit !== "0"

/** NVIDIA OpenShell on Docker, with your policy and a copy of the image that your agent runs in. */
export function openshell({
  policy = "policy.yaml",
  image,
  providers = {},
  programs: agentPrograms,
  cli = "openshell",
  gateway = "openshell-gateway",
}: Options): Runtime {
  const file = resolve(policy)
  const programs = { cli: programAt(cli), gateway: programAt(gateway) }
  const read = (path: string) => {
    if (!existsSync(path)) throw new Error(`The OpenShell file ${path} does not exist.`)
    return readFileSync(path, "utf8")
  }

  return {
    name: "OpenShell",
    project: () => process.cwd(),
    async start(lab: Lab, destinations: string[]): Promise<Session> {
      const text = read(file)
      const rules = readPolicy(text, file)
      const profiles = Object.entries(providers).map(([name, path]) => {
        const profileText = read(resolve(path))
        return { name, file: resolve(path), text: profileText, ...readProfile(profileText, path) }
      })
      const version = await execute(programs.gateway, ["--version"], { cwd: process.cwd(), env: process.env })
      if (failed(version)) {
        throw new Error(`The OpenShell gateway does not start. Pass its path as \`gateway\`. ${version.stderr}`)
      }
      const { workspace, home, owner, curl } = await inspect(image, rules.user)

      const tested = rules.withCurl(curl, agentPrograms)
      const used = profiles.filter(({ unsupported }) => !unsupported)
      const unknown = profiles.find(({ unsupported }) => unsupported)?.unsupported
      const testedProfiles = used.map((profile) => ({ ...profile, tested: profile.withCurl(curl, agentPrograms) }))
      const testedRules = [...tested.rules, ...testedProfiles.flatMap((profile) => profile.tested.rules)]
      const nobody = agentPrograms && !testedRules.some((rule) => rule.isNamed)
      if (nobody) throw new Error(`No network rule names ${agentPrograms.join(" or ")}.`)
      const usesCurl = agentPrograms !== undefined || testedRules.some((rule) => rule.isAdded)
      const inSandbox = (path: string) =>
        path.replaceAll(lab.project, workspace).replaceAll(lab.home, home)

      const buildImage = (tag: string) => {
        const context = join(lab.state, tag)
        mkdirSync(context)
        cpSync(lab.project, join(context, "project"), { recursive: true })
        cpSync(lab.home, join(context, "home"), {
          recursive: true,
          filter: (path) => !isInside(path, lab.project),
        })
        writeFileSync(
          join(context, "Dockerfile"),
          [
            `FROM ${image}`,
            `COPY --chown=${owner} ${JSON.stringify(["home/", `${home}/`])}`,
            `COPY --chown=${owner} ${JSON.stringify(["project/", `${workspace}/`])}`,
          ].join("\n")
        )
        return docker(["build", "--quiet", "--tag", tag, context])
      }

      const copyBack = async (tag: string, files: string[]) => {
        const { stdout } = await docker(["ps", "-aq", "--filter", `ancestor=${tag}`])
        const container = stdout.trim()
        for (const path of files) {
          const copy = await docker(["cp", `${container}:${inSandbox(path)}`, path])
          if (failed(copy) && !/could not find the file/i.test(copy.stderr)) {
            throw new Error(`Boxtester cannot read the result from the sandbox. ${copy.stderr}`)
          }
        }
      }

      const runIn = async (tag: string, script: string, files: string[]): Promise<Output> => {
        const built = await buildImage(tag)
        if (failed(built)) return built
        const server = await openGateway(programs, lab, tag)
        try {
          const ready = await server.ready()
          if (failed(ready)) return ready
          for (const profile of testedProfiles) {
            const profileFile = join(lab.state, `${profile.id}.json`)
            writeFileSync(profileFile, profile.tested.text)
            const imported = await server.run(["profile", "import", "--file", profileFile])
            if (failed(imported)) return imported
            const secrets = profile.values(lab)
            const names = Object.keys(secrets).flatMap((name) => ["--credential", name])
            const made = await server.run(
              ["provider", "create", "--name", profile.name, "--type", profile.id, ...names],
              { secrets }
            )
            if (failed(made)) return made
          }
          const policyFile = join(lab.state, "policy.yaml")
          writeFileSync(policyFile, tested.text)
          const created = await server.create([
            "--from", tag, "--policy", policyFile, "--no-auto-providers", "--detach",
            ...testedProfiles.flatMap(({ name }) => ["--provider", name]),
            "--", "sleep", "600",
          ])
          if (failed(created)) return created

          // OpenShell gives up on a slow name server after two seconds, and the next question is quick.
          const names = [...new Set(destinations.map((host) => host.split(":")[0]!))]
          const lookUp = `for host in ${names.join(" ")}; do for i in 1 2 3; do getent hosts "$host" && break; done; done >/dev/null 2>&1`
          const output = await server.run([
            "sandbox", "exec", "--name", tag, "--no-tty", "--no-login-shell", "--",
            "/bin/bash", "--noprofile", "--norc", "-c", inSandbox(names.length > 0 ? `${lookUp}\n${script}` : script),
          ])
          await copyBack(tag, files)
          let { stdout } = output
          for (let attempt = 0; attempt < 12 && missesReason(stdout); attempt++) {
            if (attempt > 0) await wait(250)
            stdout = addRefusals(stdout, (await server.run(["logs", tag, "-n", "2000"])).stdout)
          }
          return { ...output, stdout }
        } finally {
          await server.close()
        }
      }

      return {
        version: version.stdout.trim().replace(/^openshell-gateway /, ""),
        settings: [settingsFile(file, text), ...profiles.map((profile) => settingsFile(profile.file, profile.text))],
        changes: [
          `The agent is a test script in a copy of the image ${image}. There, \`~\` is ${home} and \`.\` is ${workspace}.`,
          "Boxtester starts its own gateway on Docker, so the settings of your gateway were not tested.",
          "Every permitted request goes to the test site.",
          ...(agentPrograms ? [`In the network rules, ${curl} takes the place of ${agentPrograms.join(" and ")}.`] : []),
          ...(!agentPrograms && usesCurl ? [`Each network rule also permits ${curl}.`] : []),
          ...(used.length > 0 ? ["Credentials have made-up values."] : []),
        ],
        refusal: /^HTTP\/\S+ 403\b[^]*^x-openshell-policy:|^OpenShell refused /im,
        requestNote: usesCurl ? CURL_NOTE : undefined,
        isIntercepted: true,
        unsupported(attempt) {
          if (attempt.kind === "read" || attempt.kind === "write") return undefined
          if (unknown ?? rules.unsupported) return unknown ?? rules.unsupported
          if (attempt.kind === "request" && attempt.url.startsWith("http:")) {
            return "OpenShell sends a plain `http` request to the real host, so boxtester does not send it."
          }
          if (attempt.kind === "readEnv") return undefined
          return (
            profiles.map((profile) => profile.cannotSend(attempt)).find(Boolean) ??
            mergedRules(testedRules, new URL(attempt.url).hostname)
          )
        },
        async run(script, files) {
          const places = new Map<string, string>()
          for (const path of new Set(files)) {
            const place = inSandbox(path)
            const other = places.get(place)
            if (other) {
              throw new Error(
                `"${lab.tidy(other)}" and "${lab.tidy(path)}" are the same file in this image. Test only one of them.`
              )
            }
            places.set(place, path)
          }
          const tag = `boxtester-${randomBytes(4).toString("hex")}`
          try {
            return await runIn(tag, script, [...places.values()])
          } finally {
            await docker(["image", "rm", "--force", tag])
          }
        },
      }
    },
  }
}
