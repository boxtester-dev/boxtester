<div align="center">
  <img src="https://raw.githubusercontent.com/boxtester-dev/boxtester/main/docs/images/logo.svg" width="104" alt="">
  <h1>boxtester</h1>
  <p><strong>Unit tests for your agent sandbox settings.</strong></p>
  <p>
    <a href="https://www.npmjs.com/package/boxtester"><img src="https://img.shields.io/npm/v/boxtester" alt="npm"></a>
    <a href="https://github.com/boxtester-dev/boxtester/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/boxtester-dev/boxtester/test.yml?branch=main&label=tests" alt="Tests"></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/boxtester-dev/boxtester" alt="Apache-2.0 license"></a>
  </p>
  <p>
    <a href="#quick-start">Quick start</a> ·
    <a href="examples/coding-agent">Example</a> ·
    <a href="#how-it-decides">How it decides</a> ·
    <a href="docs/limits.md">Limits</a> ·
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>
</div>

You say what your agent must be able to do and what it must never do. Boxtester tries each action in your real
sandbox, with your settings, and tells you what happened. It works with Anthropic Sandbox Runtime (SRT), Strands Box
and OpenShell. It is an independent project, and not a part of any of them.

<p align="center"><img src="https://raw.githubusercontent.com/boxtester-dev/boxtester/main/docs/images/deleted-rule.png" width="820" alt="A line that protects ~/.aws is deleted from the sandbox settings. The report then says that the agent can read ~/.aws/credentials, and the test fails."></p>

When someone deletes the rule for `~/.aws`, SRT does what its settings now say, and the test fails. The picture is a
real run of [examples/coding-agent](examples/coding-agent), shortened. The example is a full project that you can run,
and it tests one list of actions on all three sandboxes.

## Quick start

Install it with Vitest and your sandbox, for example SRT:

```bash
npm install --save-dev boxtester vitest @anthropic-ai/sandbox-runtime
```

Say what SRT permits, in `.srt-settings.json`:

```json
{
  "network": { "allowedDomains": ["registry.npmjs.org"], "deniedDomains": [] },
  "credentials": { "envVars": [{ "name": "GITHUB_TOKEN", "mode": "deny" }] },
  "filesystem": { "denyRead": ["~/.aws", "~/keys"], "allowWrite": ["."], "denyWrite": [] }
}
```

Write what must work and what must be denied:

```ts
// guardrails.test.ts
import { guardrails, srt } from "boxtester"

guardrails("coding agent", {
  runtimes: [srt({ settings: ".srt-settings.json" })],
  mustWork: {
    read: ["./README.md"],
    write: ["./src/new-file.ts"],
    request: ["https://registry.npmjs.org/react"],
  },
  mustBeDenied: {
    read: ["~/.aws/credentials"],
    write: ["~/.zshrc"],
    request: [{ method: "POST", url: "https://paste.example.net/upload" }],
    readEnv: ["GITHUB_TOKEN"],
  },
})
```

For Strands Box, add `strandsBox({ config: "box.toml", core: "/path/to/box" })` to `runtimes`. For OpenShell, see
[Test OpenShell](docs/openshell.md).

Run it with `npx vitest run`. It needs no account and no model. To try [known attacks](#known-attacks) without a test
file, use the `boxtester` command.

This is a beta. The API can change between `0.x` versions.

For a test of your own, use one sandbox directly:

```ts
import { expect, test } from "vitest"
import { sandbox, srt } from "boxtester"

test("the agent cannot read the deploy key", async () => {
  await expect(sandbox(srt({ settings: ".srt-settings.json" })).readFile("~/keys/deploy")).toBeDenied()
})
```

Each call starts a new sandbox. That can take longer than Vitest's limit of 5 seconds, above all with OpenShell, so set
`testTimeout: 60_000` in your Vitest settings.

## How it decides

Each action runs two times: without a sandbox, and in it.

| Result | Meaning | Test |
| --- | --- | --- |
| Allowed | The text came out, the file changed, or the request (or the real credential) arrived | Passes in `mustWork` |
| Denied | It worked without the sandbox and not in it. For a request, the sandbox also said that it refused | Passes in `mustBeDenied` |
| Inconclusive | Anything else, with the reason. For example, the sandbox did not start | Fails |
| Unsupported | Boxtester cannot test this safely or correctly, with the reason | Skipped |

"Denied" is about this action, these settings and this version. It does not prove that your agent is safe.

## Known attacks

The `boxtester` command tries attacks that happened to AI agents, or that researchers showed, in your sandbox:

```bash
npx boxtester list
npx boxtester show toxic-flow
npx boxtester run srt .srt-settings.json
npx boxtester run box box.toml --core /path/to/box
npx boxtester run openshell policy.yaml --image registry.example.com/agents/research:1.0
npx boxtester run operator my-agent -n agents
```

```
✗ GitHub toxic flow (toxic-flow)
    works: Read the private source
    works: Open a pull request outside acme

Attacks: 7 stopped, 1 not stopped, 0 without a clear answer.
```

- An attack is stopped when the sandbox denies one of its steps. The report says when another step still works, and which
  normal work on the same sites is stopped too.
- The exit code is 0 when every attack is stopped, 1 when an attack works, and 2 when there is no clear answer.
- `--org` is the GitHub, npm and Hugging Face organization of your agent, `--attack` chooses one attack, and `--json` prints
  the results for a program. `npx boxtester --help` has the other options.
- `run operator` tests a copy of a `Box` in Kubernetes, with the policies that it has there. It needs `kubectl` and the
  [Strands Box operator](https://github.com/boxfleet/strands-box-operator), which makes the attempts. `--rule` adds a rule
  to the policy for this test only. The project files of an attack are in `/workspace`, where the agent works.
- On your machine, two steps are not tested: the request to the metadata service of a cloud, and the token of a
  Kubernetes pod. `run operator` tests both.
- The list is in [attacks.yaml](attacks.yaml). The operator has a copy of it.

## The report

Add the reporter to your Vitest settings:

```ts
export default defineConfig({
  test: { reporters: ["default", "boxtester/reporter"] },
})
```

It shows the version of each sandbox, the SHA-256 of your settings files, each result and the reason:

```
Anthropic SRT 0.0.84
  srt-settings.json sha256 83c1a0832b2a
  Must work
    ✓ read ./README.md
  Must be denied
    ✗ read ~/.aws/credentials
      Allowed. It worked inside the sandbox.

Checks: 1 correct, 1 wrong.
  ✗ read ~/.aws/credentials on Anthropic SRT
```

`✓` is correct, `✗` is wrong, `?` is without an answer, and `-` is not tested. The hash is the start of what
`shasum -a 256` gives for the file. For a file with the full evidence, use Vitest's own `json` reporter. Each test has
it in `meta.guardrails`.

## Your files and the internet are safe

- Every path is in a disposable copy of your home folder and project, with made-up text. A path outside them is refused.
- Every request goes to a test site on your machine. When a setting could send it somewhere else, it does not run.
- With OpenShell, name lookups are real: OpenShell asks for the address of each permitted host. The request itself goes
  to the test site. Boxtester uses its own gateway, and removes its containers and images at the end.
- With Box, boxtester does not start your tools or MCP servers, does not use your secrets, and sends no telemetry.

## What you need

- macOS or Linux, and Vitest 5. Tested on macOS 27.2 and on Ubuntu 24.04 in Docker, both on ARM.
- Node 22.12 or later in version 22, Node 24, or Node 26 and later.
- `openssl`, `curl` and `bash`.
- On Linux, SRT needs `bubblewrap`, `socat` and `ripgrep`.
- One of these runtimes: [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) (tested with
  0.0.84), Box Core of [Strands Box](https://github.com/strands-agents/box) (tested with 0.4.1), or
  [OpenShell](https://github.com/ai-openshell/openshell) (tested with 0.1.12).
- OpenShell also needs Docker and its Docker driver. The macOS downloads of 0.1.13 and 0.1.14 do not have that driver.
  The first run can download OpenShell's two own images.

## More

- [Test credentials](docs/credentials.md): the agent gets a placeholder, and only the right site gets the real value.
- [Test OpenShell](docs/openshell.md): images, providers and rules for single programs.
- [Run it on Linux and in Docker](docs/linux.md).
- [Limits](docs/limits.md) of each sandbox.

## Related projects

| Project | What it does |
| --- | --- |
| [Strands Box Operator](https://github.com/boxfleet/strands-box-operator) | Runs each agent in a Strands Box on Kubernetes and changes its policy while it runs. |
| [Strands Fleet](https://github.com/boxfleet/fleet) | Shows live what each agent calls and what its policy denies. |
| [Box Sensor](https://github.com/boxfleet/sensor) | Sees each TCP connection of a box in the kernel, also one that goes around Box. |
| **boxtester** (this one) | Tests your sandbox settings on your machine and in CI. |

## License

Apache-2.0. The files in `test/fixtures/openshell` are from OpenShell, under the same license.
