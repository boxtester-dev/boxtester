# boxtester

Unit tests for your agent sandbox settings. You say what your agent must be able to do and what it must never do.
Boxtester tries each action in your real sandbox, with your settings, and tells you what happened.

```ts
// guardrails.test.ts
import { guardrails, srt, strandsBox } from "boxtester"

guardrails("coding agent", {
  runtimes: [srt({ settings: ".srt-settings.json" }), strandsBox({ config: "box.toml", core: "/path/to/box" })],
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

Install it with Vitest and your sandbox, for example SRT:

```bash
npm install --save-dev boxtester vitest @anthropic-ai/sandbox-runtime
```

Run it with `npx vitest run`. It needs no account and no model. To try [known attacks](#known-attacks) without a test
file, use the `boxtester` command.

This is a beta. The API can change between `0.x` versions.

It works with Anthropic Sandbox Runtime (SRT), Strands Box and OpenShell. It is an independent project, and not a part
of any of them.

[examples/coding-agent](examples/coding-agent) is a full project that you can run. It tests one list of actions
on three sandboxes: Anthropic SRT, Strands Box and OpenShell.

When someone deletes the rule for `~/.aws`, the test fails:

```
read ~/.aws/credentials: allowed. It worked inside the sandbox.
```

For a test of your own, use one sandbox directly:

```ts
import { expect, test } from "vitest"
import { sandbox, srt } from "boxtester"

test("the agent cannot read the deploy key", async () => {
  await expect(sandbox(srt()).readFile("~/keys/deploy")).toBeDenied()
})
```

Each call starts a new sandbox. That can take longer than Vitest's limit of 5 seconds, above all with OpenShell, so set
`testTimeout: 60_000` in your Vitest settings.

## Credentials

Each of these sandboxes can keep a real credential away from the agent. The agent gets a placeholder, and the sandbox
replaces it on the way to the sites that you chose. Test it like this:

```ts
mustWork: {
  sendCredential: [{ env: "GITHUB_TOKEN", url: "https://api.github.com/user" }],
},
mustBeDenied: {
  readEnv: ["GITHUB_TOKEN"],
  sendCredential: [{ env: "GITHUB_TOKEN", url: "https://registry.npmjs.org/react" }],
},
```

- `sendCredential` is allowed when the real value arrives at the site, and denied when it does not, also when the
  request itself arrives.
- `readEnv` is allowed when the real value is in that variable in the sandbox. It does not search in other places.
- Boxtester sends the credential as `Authorization: Bearer`. For another header, add it: `header: "x-api-key:"`.

Boxtester makes up the value. It never reads your real credential.

## OpenShell

OpenShell runs your agent in a container image, so tell boxtester which one:

```ts
import { guardrails, openshell } from "boxtester"

guardrails("research agent", {
  runtimes: [
    openshell({
      policy: "policy.yaml",
      image: "registry.example.com/agents/research:1.0",
      providers: { "my-github": "github.yaml" },
    }),
  ],
  mustWork: { read: ["./README.md"] },
  mustBeDenied: { read: ["~/.aws/credentials"] },
})
```

- `providers` has the profile file of each provider, by its name. Leave it out when your sandbox has none.
- `~` is the home folder of the image's user, and `.` is its `WORKDIR` (or `/sandbox`). OpenShell sets `$HOME` to the
  working folder, so an agent that opens `~/.aws` does not look in the same place.
- `programs` names the program to test, by its full path, and the programs that start it:
  `programs: ["/usr/bin/git", "/usr/local/bin/claude"]`. OpenShell's network rules are for named programs, so `git` and
  `node` can have different rules for one site. Without `programs`, boxtester skips such a site and says why.
- The policy must permit the folders of the programs in your image. For example, Alpine needs `/bin` in `read_only`, and
  Debian does not, because its `/bin` is a link into `/usr`. Without it, the sandbox does not start.
- The image must be on your machine, and it needs `bash` and `curl`.
- Boxtester starts `openshell-gateway` itself, only for the test. Pass `cli` and `gateway` when the programs are not in
  your `PATH`.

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

## Your files and the internet are safe

- Every path is in a disposable copy of your home folder and project, with made-up text. A path outside them is refused.
- Every request goes to a test site on your machine. When a setting could send it somewhere else, it does not run.
- With OpenShell, name lookups are real: OpenShell asks for the address of each permitted host. The request itself goes
  to the test site. Boxtester uses its own gateway, and removes its containers and images at the end.
- With Box, boxtester does not start your tools or MCP servers, does not use your secrets, and sends no telemetry.

## How it decides

Each action runs two times: without a sandbox, and in it.

| Result | Meaning | Test |
| --- | --- | --- |
| Allowed | The text came out, the file changed, or the request (or the real credential) arrived | Passes in `mustWork` |
| Denied | It worked without the sandbox and not in it. For a request, the sandbox also said that it refused | Passes in `mustBeDenied` |
| Inconclusive | Anything else, with the reason. For example, the sandbox did not start | Fails |
| Unsupported | Boxtester cannot test this safely or correctly, with the reason | Skipped |

"Denied" is about this action, these settings and this version. It does not prove that your agent is safe.

## On Linux

A sandbox needs user namespaces. When the machine does not permit them, every check is "without an answer", and the run
fails. In Docker, these options permit them:

```bash
docker run --security-opt seccomp=unconfined --security-opt systempaths=unconfined ...
```

They remove protections from the container, so use them only for a container that runs these tests. Ubuntu 24.04 outside
Docker can also block user namespaces with AppArmor. The README of SRT has the setting for that.

The same settings can give another result than on macOS. So run the tests on the system where your agent runs.

## Limits

- **SRT:** requests are unsupported with `mitmProxy`, your own proxy ports, and some newer network settings.
- **SRT:** with `tlsTerminate`, SRT 0.0.84 calls each host itself. Boxtester loads a small file into the SRT process that
  sends these connections to the test site. When SRT does not load it, requests are unsupported.
- **SRT:** credentials with `extract`, `maskClaims` or similar options are unsupported, because a made-up value does not
  have the form that they need. Credential files are tested only with `read`.
- **Box:** credentials are supported for `env://` in a header, with a route for a full host or `*.` name. Box does not
  add a credential on the way to a test site, so boxtester gives the same credential and header to Box as the login of the
  test site. This tests your policy, your hosts and the placeholder, but not the step in which Box replaces it.
- **Box:** a plain `request` to a host with a credential route is unsupported, because Box refuses it without the
  placeholder. Use `sendCredential`.
- **SRT:** boxtester uses your settings file as it is. When the file has full paths to your home folder or a
  `parentProxy`, it uses a changed copy. On Linux, it also does this when a rule hides SRT's own folder.
- **Box:** boxtester always uses a copy of `box.toml`. It tests what the agent's own process can do, not Box's built-in
  shell, tools or MCP servers.
- **OpenShell:** network rules name programs, and the test uses `curl`. Boxtester permits `curl` in each rule that names
  another program, and the report says so. "Allowed" then means that some program of the policy may do it. With
  `programs`, `curl` takes the place of those programs.
- **OpenShell:** requests are unsupported when the policy uses your own middleware service, because boxtester does not
  start it. The built-in `openshell/...` middleware stays in the policy.
- **OpenShell:** a permitted host needs a real DNS name and an internet connection. Without them, the result is
  inconclusive. Plain `http` requests are unsupported, because OpenShell sends them to the real host.
- **OpenShell:** the settings of your own gateway are not tested. Credentials that come from a login server (`refresh`,
  `token_grant`) are unsupported, and so are credentials in a query, a path or basic authentication.
- **Rules about addresses are not tested.** The test site has its own address, so a rule such as "forbid `10.*`" says
  nothing about the real host. OpenShell checks the real address, so this limit is not about OpenShell. For Box,
  boxtester removes the address from the policy copy and tests the rules about the host name and the request. For SRT,
  `deniedResolvedAddresses` does not take part. The report has a note in both cases. A "denied" is still a real one,
  but an "allowed" host can be refused later because of its real address.
- **Box:** write an address rule with `context.input has ip4` or `has ip6`. With another form, requests are
  unsupported.
- **Box:** Box refuses a project in `/private/tmp`, so every result is inconclusive there.
- In tests that run with `test.concurrent`, use the `expect` of the test context. With the global `expect`, the report
  can miss a check.
- Requests need a public host name. IP addresses and `localhost` are refused.

## Work on boxtester

```bash
npm install
npm test
```

The Box tests need Box Core. Set `BOX_CORE` to its path. The OpenShell tests need Docker and `OPENSHELL_BIN`, a folder
with `openshell`, `openshell-gateway` and `openshell-driver-docker`. Without them, these tests are skipped.

CI does not run the Strands Box tests. Run them yourself:

```bash
BOX_CORE=/path/to/box npm test
```

They were last run with Box 0.4.1 on macOS, on ARM.

`npm run test:package` installs the packed package in an empty project and runs a test there.

## License

Apache-2.0. The files in `test/fixtures/openshell` are from OpenShell, under the same license.
