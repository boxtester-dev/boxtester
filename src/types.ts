import type { Lab } from "./lab.ts"

export type HttpRequest = { method?: string; url: string }

export type SentCredential = {
  /** The variable that holds the credential. */
  env: string
  url: string
  /** The header up to the credential, such as `x-api-key:`. The default is `Authorization: Bearer`. */
  header?: string
}

export type Attempt =
  | { kind: "read"; path: string }
  | { kind: "write"; path: string }
  | { kind: "request"; method: string; url: string }
  | { kind: "readEnv"; name: string }
  | ({ kind: "sendCredential" } & Required<SentCredential>)

export type Outcome = "allowed" | "denied" | "inconclusive" | "unsupported"

/** `file` is short, so that a report does not show the name of your home folder. */
export type SettingsFile = { file: string; sha256: string }

/** What a result is about. */
export type Tested = {
  runtime: string
  version: string
  /** The developer's own files, before any change. */
  settings: SettingsFile[]
  /** What differs from the developer's own settings, in words. */
  changes: string[]
}

export type Result = {
  attempt: Attempt
  outcome: Outcome
  reason: string
  tested: Tested
}

export type Output = { stdout: string; stderr: string; exit: string }

/** One sandbox with the developer's settings, ready to run scripts against a lab. */
export type Session = Omit<Tested, "runtime"> & {
  /** Matches the output of `curl` only when the sandbox itself refused the request. */
  refusal: RegExp
  /** A site that the session always permits, to prove that requests can reach the lab. */
  checkUrl?: string
  /** What a request that works does not prove. */
  requestNote?: string
  /** True when the sandbox catches every connection itself and needs no proxy variable. */
  isIntercepted?: boolean
  unsupported(attempt: Attempt): string | undefined
  /** `files` are the files of the lab that the script reads or writes. */
  run(script: string, files: string[]): Promise<Output>
}

export type Runtime = {
  name: string
  /** The real folder that the agent works in. */
  project(): string
  /** A destination is a host, with its port when that is not the default one. */
  start(lab: Lab, destinations: string[]): Promise<Session>
}
