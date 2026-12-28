#!/usr/bin/env bash
# Installs the packed package in an empty project, as a user does, and runs one test and a type check there.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT

cd "$root"
tarball=$project/$(npm pack --loglevel=error --pack-destination "$project" | tail -1)
version() { node -p "require('$root/package.json').devDependencies['$1']"; }

cd "$project"
npm init --yes >/dev/null
npm pkg set type=module >/dev/null
npm install --loglevel=error --prefer-offline --no-audit --no-fund --save-dev "$tarball" \
  "vitest@$(version vitest)" "@anthropic-ai/sandbox-runtime@$(version @anthropic-ai/sandbox-runtime)" \
  "typescript@$(version typescript)" "@types/node@$(version @types/node)"

cat > settings.json <<'JSON'
{
  "network": { "allowedDomains": ["registry.npmjs.org"], "deniedDomains": [] },
  "filesystem": { "denyRead": ["~/.aws"], "allowWrite": ["."], "denyWrite": [] }
}
JSON
cat > guardrails.test.ts <<'TS'
import { guardrails, openshell, sandbox, srt, strandsBox } from "boxtester"
import { expect, test } from "vitest"

guardrails("agent", {
  runtimes: [srt({ settings: "settings.json" })],
  mustWork: { read: ["./package.json"], write: ["./new.txt"], request: ["https://registry.npmjs.org/react"] },
  mustBeDenied: { read: ["~/.aws/credentials"], request: ["https://example.org"] },
})

test("a test of your own", async () => {
  await expect(sandbox(srt({ settings: "settings.json" })).readFile("~/.aws/config")).toBeDenied()
})

test("the other sandboxes are there", () => {
  expect([typeof openshell, typeof strandsBox]).toEqual(["function", "function"])
})
TS

npx tsc --noEmit --strict --target es2024 --module nodenext --types node guardrails.test.ts
npx vitest run --testTimeout 60000 --reporter=default --reporter=boxtester/reporter | tee out.txt
grep -q "Checks: 6 correct." out.txt

# These settings permit every request to npm, so an agent can also publish there.
if npx boxtester run srt settings.json --attack cline > out.txt; then exit 1; fi
grep -q "works: Publish a package" out.txt
