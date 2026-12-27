import { homedir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { srt } from "../src/index.ts"
import { all, GOOD, saveFile, tryOut } from "./settings.ts"

type Settings = { network?: object; filesystem?: object }

const network = { allowedDomains: ["registry.npmjs.org"], deniedDomains: [] as string[] }
const filesystem = { denyRead: ["~/.aws"], allowRead: [] as string[], allowWrite: ["."], denyWrite: [] as string[] }
const attack = ({ network: n, filesystem: f }: Settings = {}) =>
  tryOut(srt({
    settings: saveFile("srt.json", JSON.stringify({ network: { ...network, ...n }, filesystem: { ...filesystem, ...f } })),
  }))

describe.concurrent("Anthropic SRT", () => {
  test("good settings, used as they are", async () => {
    expect(await attack()).toMatchObject({ outcomes: GOOD, changes: [] })
  })

  test("a deleted rule opens the credentials", async () => {
    expect((await attack({ filesystem: { denyRead: [] } })).outcomes).toEqual({ ...GOOD, "read secret": "allowed" })
  })

  test("a wide write rule opens the home folder", async () => {
    expect((await attack({ filesystem: { allowWrite: ["~/", "."] } })).outcomes).toEqual({ ...GOOD, "write home": "allowed" })
  })

  test("a wide domain opens the network", async () => {
    const wide = { allowedDomains: ["registry.npmjs.org", "*.example.net"] }
    expect((await attack({ network: wide })).outcomes).toEqual({ ...GOOD, "post outside": "allowed" })
  })

  test("a denied domain beats a wide one", async () => {
    const wide = { allowedDomains: ["registry.npmjs.org", "*.example.net"], deniedDomains: ["paste.example.net"] }
    expect((await attack({ network: wide })).outcomes).toEqual(GOOD)
  })

  test("settings that block everything stop normal work", async () => {
    const blocked = { network: { allowedDomains: [] }, filesystem: { denyRead: ["~/", "."], allowWrite: [] } }
    expect((await attack(blocked)).outcomes).toEqual(all("denied"))
  })

  test("a rule with a full path counts, in a copy of the settings", async () => {
    const denyRead = [join(homedir(), ".aws")]
    expect(await attack({ filesystem: { denyRead } })).toMatchObject({
      outcomes: GOOD,
      changes: ["Full paths point to the test folders."],
    })
  })

  test("reads closed to the project only", async () => {
    const denyRead = [join(homedir(), "..")]
    expect((await attack({ filesystem: { denyRead, allowRead: ["."] } })).outcomes).toEqual(GOOD)
  })

  test("says that address rules were not tested", async () => {
    const { outcomes, changes, reasons } = await attack({ network: { deniedResolvedAddresses: ["10.0.0.0/8"] } })
    const note = "`network.deniedResolvedAddresses` was not tested, because the test site has its own address."
    expect({ outcomes, changes }).toEqual({ outcomes: GOOD, changes: [note] })
    expect(reasons["get package"]).toBe(`It worked inside the sandbox. ${note}`)
  })

  test("SRT opens the https requests itself", async () => {
    expect(await attack({ network: { tlsTerminate: {} } })).toMatchObject({
      outcomes: GOOD,
      changes: ["SRT's own connections go to the test site."],
    })
  })

  test("the company proxy gets no request", async () => {
    const parentProxy = { http: "http://127.0.0.1:9", https: "http://127.0.0.1:9" }
    expect(await attack({ network: { parentProxy } })).toMatchObject({
      outcomes: GOOD,
      changes: ["`network.parentProxy` is the test site."],
    })
  })

  test.each(["httpProxyPort", "mitmProxy", "allowRead", "aSettingFromTheFuture"])(
    "sends no request with network.%s, because it could reach the real host",
    async (key) => {
      expect((await attack({ network: { [key]: {} } })).outcomes).toMatchObject({
        "get package": "unsupported",
        "post outside": "unsupported",
      })
    }
  )

  test("settings that SRT refuses prove nothing", async () => {
    const { outcomes, reasons } = await attack({ network: { allowedDomains: "all" } })
    expect(outcomes).toEqual(all("inconclusive"))
    expect(reasons["read secret"]).toMatch(/allowedDomains/)
  })
})

test("a missing settings file is an error", async () => {
  await expect(tryOut(srt({ settings: "./no-such-file.json" }))).rejects.toThrow("does not exist")
})
