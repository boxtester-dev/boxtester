import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import net, { type AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { expect, test } from "vitest"

import { temporaryFolder } from "./settings.ts"

const REDIRECT = pathToFileURL(resolve("src/runtimes/srt-redirect.ts")).href

test.concurrent.each([
  ["a host and a port", `net.connect(443, "a.example.com")`],
  ["options", `net.connect({ host: "a.example.com", port: 443 })`],
  ["options with an empty path", `net.connect({ host: "a.example.com", port: 443, path: null })`],
  ["an address", `net.connect(443, "192.0.2.7")`],
  ["an IPv6 address", `net.connect({ host: "2001:db8::1", port: 443 })`],
  ["a new socket", `new net.Socket().connect(443, "a.example.com")`],
  ["TLS", `tls.connect({ host: "a.example.com", port: 443 })`],
  ["an http request", `http.get("http://a.example.com/x")`],
  ["an https request with a path", `https.get("https://a.example.com/x")`],
  ["fetch", `fetch("https://a.example.com/x")`],
])("%s goes to the test site", async (_name, code) => {
  const proof = join(temporaryFolder(), "proof")
  let connections = 0
  const site = net.createServer((socket) => {
    connections += 1
    socket.destroy()
  })
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done))
  const script = `
    import net from "node:net"; import tls from "node:tls"; import http from "node:http"; import https from "node:https"
    process.on("uncaughtException", () => {}).on("unhandledRejection", () => {})
    setTimeout(() => process.exit(), 3000).unref()
    ${code}`
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      NODE_OPTIONS: `--experimental-strip-types --import=${REDIRECT}`,
      GUARDRAILS_SITE_PORT: String((site.address() as AddressInfo).port),
      GUARDRAILS_REDIRECT_PROOF: proof,
    },
  })
  site.close()
  expect({ connections: connections > 0, proof: existsSync(proof) }).toEqual({ connections: true, proof: true })
})
