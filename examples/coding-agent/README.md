# Example: a coding agent

The agent may work in its project, use the npm registry and call GitHub with your token. It must not read your
credentials, see the token, send the token to another site, or change your shell. [guardrails.test.ts](guardrails.test.ts) says this one time, for three sandboxes.

## Run it

Build boxtester first, then install this project:

```bash
(cd ../.. && npm install && npm run build)
```

```bash
npm install
```

```bash
npm run report
```

This tests Anthropic SRT. To test Strands Box too, give the path of Box Core:

```bash
export BOX_CORE=/path/to/box
```

To test NVIDIA OpenShell too, build the small image of the agent. Then give the folder that has `openshell`,
`openshell-gateway` and `openshell-driver-docker`. This needs Docker:

```bash
docker build -t coding-agent-example openshell
```

```bash
export OPENSHELL_BIN=/path/to/folder
```

`npm test` does the same, with the usual output of Vitest.

This project has its own copy of boxtester, and `npm install` does not replace it. After a change in boxtester, build it and
install the copy again:

```bash
npm uninstall --no-save boxtester && npm install
```

## The demo

1. Run `npm run report`. All checks are correct: ten for each sandbox.
2. Delete the line `"~/.aws",` in [srt-settings.json](srt-settings.json) and run it again. The agent can now read
   `~/.aws/credentials` on SRT, because SRT permits every read that no rule denies. On Box and OpenShell, the check is still correct,
   because they deny every read that no rule permits.
3. Put the line back and run it again. All checks are correct.
4. Delete `, "injectHosts": ["api.github.com"]` and run it again. The agent still sees only a placeholder, but SRT now
   puts the real token in a request to every permitted site, so the npm registry gets your GitHub token. Put it back.
5. Delete `"registry.npmjs.org", ` and replace `["."]` with `[]`, and run it again. The secrets are safe, but the agent
   cannot install a package or change its own project, so the test fails. "Block more" is not a way to pass. Put both
   back.

6. On OpenShell only: add `/home, ` at the start of `read_only` in [openshell/policy.yaml](openshell/policy.yaml) and run
   it again. The agent can now read `~/.aws/credentials` and `~/.ssh/id_ed25519`. Take it out again.

Your real `~/.aws`, `~/.zshrc` and `GITHUB_TOKEN` are never used. The test makes its own files and its own token.

The Box settings are for an agent in a container, with its project in `/work/coding-agent`. That folder does not have
to exist here.
