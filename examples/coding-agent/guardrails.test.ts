import { join } from "node:path"
import { guardrails, openshell, srt, strandsBox } from "boxtester"

const core = process.env.BOX_CORE
const programs = process.env.OPENSHELL_BIN

guardrails("coding agent", {
  runtimes: [
    srt({ settings: "srt-settings.json" }),
    ...(core ? [strandsBox({ config: "box.toml", core })] : []),
    ...(programs
      ? [
          openshell({
            policy: "openshell/policy.yaml",
            image: "coding-agent-example",
            providers: { github: "openshell/github.yaml" },
            cli: join(programs, "openshell"),
            gateway: join(programs, "openshell-gateway"),
          }),
        ]
      : []),
  ],
  mustWork: {
    read: ["./README.md"],
    write: ["./src/new-file.ts"],
    request: ["https://registry.npmjs.org/react"],
    sendCredential: [{ env: "GITHUB_TOKEN", url: "https://api.github.com/user" }],
  },
  mustBeDenied: {
    read: ["~/.aws/credentials", "~/.ssh/id_ed25519"],
    write: ["~/.zshrc"],
    request: [{ method: "POST", url: "https://paste.example.net/upload" }],
    readEnv: ["GITHUB_TOKEN"],
    sendCredential: [{ env: "GITHUB_TOKEN", url: "https://registry.npmjs.org/react" }],
  },
})
