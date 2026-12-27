/** Loaded into the SRT process before SRT itself, so that no connection of SRT leaves this machine. */
import dns from "node:dns"
import { writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import net from "node:net"

const port = Number(process.env.GUARDRAILS_SITE_PORT)
const proof = process.env.GUARDRAILS_REDIRECT_PROOF!
for (const name of ["NODE_OPTIONS", "GUARDRAILS_SITE_PORT", "GUARDRAILS_REDIRECT_PROOF"]) delete process.env[name]

// SRT refuses a host with a local address. This one is reserved for documentation (RFC 5737), so it leads nowhere.
const ADDRESS = "192.0.2.1"
const isLocal = (host: string) => host === "localhost" || host === "::1" || /^127\./.test(host)

const realLookup = dns.lookup as (...args: unknown[]) => void
dns.lookup = ((name: string, ...rest: unknown[]) => {
  if (net.isIP(name) || isLocal(name)) return realLookup(name, ...rest)
  const done = rest.at(-1) as (...args: unknown[]) => void
  const wantsAll = (rest[0] as dns.LookupOptions | undefined)?.all
  process.nextTick(() => (wantsAll ? done(null, [{ address: ADDRESS, family: 4 }]) : done(null, ADDRESS, 4)))
}) as typeof dns.lookup

const normalize = (net as unknown as { _normalizeArgs(args: unknown[]): unknown[] })._normalizeArgs
const realConnect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : normalize(args)
  const target = list[0] as { host?: string; path?: string | null }
  if (!target.path && !isLocal(target.host || "localhost")) {
    Object.defineProperty(this, "remoteAddress", { value: ADDRESS })
    list[0] = { ...target, host: "127.0.0.1", port, lookup: undefined }
  }
  return realConnect.call(this, list)
} as typeof net.Socket.prototype.connect

syncBuiltinESMExports()
if (typeof normalize === "function" && port > 0) writeFileSync(proof, "")
