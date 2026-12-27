import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { stringify } from "smol-toml"

import type { Lab } from "../lab.ts"
import { execute } from "../process.ts"
import type { Output } from "../types.ts"

export type Programs = { cli: string; gateway: string }

/** The first start can download OpenShell's own images. */
const CREATE_TIMEOUT_MS = 100_000
const START_ATTEMPTS = 60

export const docker = (args: string[], timeout?: number) =>
  execute("docker", args, { cwd: process.cwd(), env: process.env }, timeout)

async function dockerSocket(): Promise<string> {
  const { stdout, stderr } = await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
  const [, socket] = stdout.trim().match(/^unix:\/\/(.+)$/) ?? []
  if (!socket) throw new Error(`OpenShell needs Docker on this machine. ${stdout}${stderr}`)
  return socket
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function stop(gateway: ChildProcess) {
  if (gateway.exitCode !== null || gateway.signalCode !== null) return
  const ended = new Promise((resolve) => gateway.once("exit", resolve))
  gateway.kill("SIGTERM")
  await Promise.race([ended, wait(10_000, undefined, { ref: false })])
  if (gateway.exitCode === null && gateway.signalCode === null) gateway.kill("SIGKILL")
}

/** A gateway of its own for one run. It does not touch the developer's gateway, and all its requests go to the lab. */
export async function openGateway({ cli, gateway }: Programs, lab: Lab, label: string) {
  const socket = await dockerSocket()
  const port = await freePort()
  // Not in `lab.state`: the socket paths of the gateway are longer than the temporary folder of macOS permits.
  const home = mkdtempSync(join(realpathSync("/tmp"), "guard-"))
  const tls = join(home, "tls")
  const removeHome = () => rmSync(home, { recursive: true, force: true })
  const env = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: home,
    OPENSHELL_LOCAL_TLS_DIR: tls,
    OPENSHELL_TELEMETRY_ENABLED: "false",
  }
  const options = { cwd: home, env }
  const certificates = await execute(
    gateway,
    ["generate-certs", "--output-dir", tls, "--server-san", "host.docker.internal"],
    options
  )
  if (certificates.exit !== "0") {
    removeHome()
    throw new Error(`The OpenShell gateway does not start: ${certificates.stderr}`)
  }

  // Docker Desktop has its own network, so its containers reach this machine only by name.
  const isDesktop = process.platform === "darwin"
  const config = join(home, "gateway.toml")
  const userDrivers = join(homedir(), ".local/libexec/openshell")
  writeFileSync(
    config,
    stringify({
      openshell: {
        version: 2,
        gateway: {
          bind_address: `127.0.0.1:${port}`,
          compute_driver: "docker",
          ...(existsSync(userDrivers) ? { driver_dir: userDrivers } : {}),
        },
        drivers: {
          docker: {
            socket_path: socket,
            image_pull_policy: "if_not_present",
            sandbox_label: label,
            supervisor_network_mode: isDesktop ? "bridge" : "host",
            https_proxy: `http://${isDesktop ? "host.docker.internal" : "127.0.0.1"}:${lab.site.port}`,
            proxy_ca_bundle: lab.site.certificateAuthority,
          },
        },
      },
    })
  )

  const server = spawn(gateway, ["--config", config], { ...options, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""
  const keep = (chunk: Buffer) => (log = (log + chunk).slice(-20_000))
  server.stdout.on("data", keep)
  server.stderr.on("data", keep)
  server.on("error", (error) => (log += error.message))

  const run = (args: string[], { secrets = {}, timeout }: { secrets?: Record<string, string>; timeout?: number } = {}) =>
    execute(cli, args, { cwd: home, env: { ...env, ...secrets } }, timeout)

  const ready = async (): Promise<Output> => {
    for (let attempt = 0; attempt < START_ATTEMPTS && server.exitCode === null; attempt++) {
      if (log.includes("Gateway listener bound")) {
        return run(["gateway", "add", `https://127.0.0.1:${port}`, "--local", "--name", label])
      }
      await wait(250)
    }
    const error = log.slice(Math.max(0, log.indexOf("Error:")))
    return { stdout: "", stderr: `The OpenShell gateway does not start: ${error}`, exit: String(server.exitCode) }
  }

  return {
    run,
    ready,
    create: (args: string[]) =>
      run(["sandbox", "create", "--name", label, ...args], { timeout: CREATE_TIMEOUT_MS }),
    async close() {
      const containers = async () => {
        const filter = `label=openshell.ai/sandbox-namespace=${label}`
        return (await docker(["ps", "-aq", "--filter", filter])).stdout.split("\n").filter(Boolean)
      }
      if (server.exitCode === null) await run(["sandbox", "delete", label])
      for (let attempt = 0; attempt < 40 && (await containers()).length > 0; attempt++) await wait(250)
      await stop(server)
      const left = await containers()
      if (left.length > 0) await docker(["rm", "--force", "--volumes", ...left])
      removeHome()
    },
  }
}
