# Contributing

Thank you for helping. Open an issue before a large change, so that we can agree on it first.

## Run the checks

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

## Pull requests

- Keep each pull request to one change, and link its issue.
- Say what changes and why, and how you tested it.
- Add or update a test when behavior changes, and update the docs that describe it.
