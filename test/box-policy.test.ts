import { expect, test } from "vitest"

import { withoutAddresses } from "../src/runtimes/box-policy.ts"

test("removes the address test in every layout, and nothing in text or comments", () => {
  const policy = `// context.input has ip4
@description("context.input has ip4 \\" ip4")
forbid (principal, action, resource)
when { !(context.input has ip4) || (context . input // ip4
  has ip6 && context.input.ip6 like "fe8*") || context.input has port };`
  expect(withoutAddresses(policy)).toEqual({
    policy: `// context.input has ip4
@description("context.input has ip4 \\" ip4")
forbid (principal, action, resource)
when { !(false) || (false && context.input.ip6 like "fe8*") || context.input has port };`,
    hasAddressRules: true,
    isUnknown: false,
  })
})

test("leaves a policy without address rules as it is", () => {
  const policy = 'permit (principal, action, resource) when { context.input.host == "ip4.example.com" };'
  expect(withoutAddresses(policy)).toEqual({ policy, hasAddressRules: false, isUnknown: false })
})

test.each([
  'context.input has "ip4"',
  'context["input"] has ip4',
  "(context.input) has ip6",
  "context has input.ip4",
  'context.input["ip6"] == "::1"',
])("knows that it does not know `%s`", (form) => {
  expect(withoutAddresses(`forbid (principal, action, resource) when { ${form} };`).isUnknown).toBe(true)
})
