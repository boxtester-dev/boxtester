import type { TomlTable, TomlValue } from "smol-toml"

import type { Lab } from "../lab.ts"
import type { Attempt } from "../types.ts"

type Route = {
  destinations: string[]
  secret?: TomlTable
  hasBackend: boolean
}

const isTable = (value: TomlValue | undefined): value is TomlTable =>
  typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)

const DESTINATION = /^([^:/]+)(?::(\d+))?(\/.*)?$/

function matches(destination: string, host: string, port: string): boolean {
  const [, pattern = "", patternPort] = destination.toLowerCase().match(DESTINATION) ?? []
  const name = pattern.replace(/\.$/, "")
  const isHost = name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name
  return isHost && (patternPort ? patternPort === port : port === "443" || port === "80")
}

const refOf = (route: Route | undefined) => (typeof route?.secret?.ref === "string" ? route.secret.ref : "")
const isSigned = ({ secret }: Route, ref: string) =>
  ref.startsWith("aws://") || (ref.startsWith("credsd://") && secret?.type !== "token")

function headerOf({ secret }: Route) {
  const header = typeof secret?.header === "string" ? secret.header : "Authorization"
  const isAuthorization = header.toLowerCase() === "authorization"
  const prefix = typeof secret?.prefix === "string" ? secret.prefix : isAuthorization ? "Bearer " : ""
  return { header, prefix }
}

/** The developer's `[egress]` tables. A real secret never takes part, only the lab's made-up ones. */
export function routesIn(egress: TomlValue | undefined) {
  const routes = Object.values(isTable(egress) ? egress : {})
    .filter(isTable)
    .map((table): Route => ({
      destinations: Array.isArray(table.destinations) ? table.destinations.map(String) : [],
      secret: isTable(table.secret) ? table.secret : undefined,
      hasBackend: Array.isArray(table.backends) && table.backends.length > 0,
    }))

  const routeTo = (host: string, port: string) =>
    routes.find(({ destinations }) => destinations.some((destination) => matches(destination, host, port)))
  const routeFor = (url: string) => {
    const { hostname, port, protocol } = new URL(url)
    return routeTo(hostname, port || (protocol === "https:" ? "443" : "80"))
  }

  return {
    /** The same routes, to the test site. */
    tested(destinations: string[], lab: Lab): TomlTable {
      const placeholder = ({ secret }: Route): TomlTable => ({
        ref: refOf({ secret } as Route),
        ...(secret?.phantom_prefix ? { phantom_prefix: secret.phantom_prefix } : {}),
      })
      const isTested = (route: Route | undefined): route is Route => {
        const [, name] = refOf(route).match(/^env:\/\/(.+)$/) ?? []
        return name !== undefined && lab.credentials.has(name)
      }
      const tables = destinations.map((destination): TomlTable => {
        const [host = "", port = "443"] = destination.split(":")
        const route = routeTo(host, port)
        if (!isTested(route) || route.hasBackend) {
          return { destinations: [destination], backends: [{ url: `http://127.0.0.1:${lab.site.port}` }] }
        }
        const { header, prefix } = headerOf(route)
        // Box never adds the secret of a route on the way to a backend, so the backend gets it as its own.
        const auth = { ref: refOf(route), header, prefix }
        return {
          destinations: [destination],
          secret: placeholder(route),
          backends: [{ url: `https://localhost:${lab.site.securePort}`, auth }],
        }
      })
      // Box puts the placeholder in the sandbox only for a secret that has a route.
      const unused = new Map(routes.filter(isTested).map((route) => [refOf(route), route]))
      const placeholders = [...unused.values()].map((route, index): TomlTable => ({
        destinations: [`guardrails-placeholder-${index}.example`],
        secret: placeholder(route),
      }))
      return Object.fromEntries([...tables, ...placeholders].map((table, index) => [`guardrails_${index}`, table]))
    },

    unsupported(attempt: Attempt): string | undefined {
      if (attempt.kind === "readEnv") {
        const isFilledByBox = routes.some((route) => {
          const ref = refOf(route)
          const isAwsKey = isSigned(route, ref) && /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/.test(attempt.name)
          return isAwsKey || (!ref.startsWith("env://") && route.secret?.env === attempt.name)
        })
        return isFilledByBox ? "Box gets this credential from another source than `env://`." : undefined
      }
      if (attempt.kind !== "request" && attempt.kind !== "sendCredential") return undefined
      const route = routeFor(attempt.url)
      if (!route?.secret) return undefined
      const ref = refOf(route)
      if (attempt.kind === "request") {
        const needsPlaceholder = !route.hasBackend && !isSigned(route, ref) && route.secret.inject !== "always"
        return needsPlaceholder
          ? "Box refuses a request to this host without the credential of its route. Use `sendCredential`."
          : undefined
      }
      if (route.hasBackend) return "The route has its own backend, and boxtester does not call it."
      if (route.destinations.some((destination) => destination.includes("/"))) {
        return "The route depends on the path, and boxtester tests only routes for a full host."
      }
      if (!ref.startsWith("env://")) return `Boxtester does not use the credential source \`${ref.split("://")[0]}://\`.`
      if (typeof route.secret.placement === "string" && route.secret.placement !== "header") {
        return `Boxtester does not know the placement \`${route.secret.placement}\`.`
      }
      const { header, prefix } = headerOf(route)
      const tidy = (text: string) => text.replace(/\s*:\s*/, ":").trim().replace(/^[^:]*/, (name) => name.toLowerCase())
      const wanted = `${header}: ${prefix}`.trim()
      return tidy(wanted) === tidy(attempt.header)
        ? undefined
        : `The route uses the header \`${wanted}\`, and the test uses \`${attempt.header}\`. Set \`header\`.`
    },
  }
}
