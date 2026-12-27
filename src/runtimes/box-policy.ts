const GAP = String.raw`(?:\s|//[^\n]*\n)*`
const INPUT = String.raw`\bcontext${GAP}\.${GAP}input`
const TOKENS = new RegExp(
  [
    String.raw`(?<text>"(?:\\.|[^"\\])*")`,
    String.raw`(?<comment>//[^\n]*)`,
    String.raw`(?<guard>${INPUT}${GAP}\bhas${GAP}\bip[46]\b)`,
    String.raw`(?<read>${INPUT}${GAP}\.${GAP}ip[46]\b)`,
    String.raw`(?<other>\bip[46]\b)`,
  ].join("|"),
  "gs"
)

/**
 * Box decides on the name first, without an address, and then again on the address that it dials. The test site has
 * its own address, so this copy of the policy never sees one: both decisions are then the decision on the name.
 */
export function withoutAddresses(policy: string): { policy: string; hasAddressRules: boolean; isUnknown: boolean } {
  let hasAddressRules = false
  let isUnknown = false
  const changed = policy.replace(TOKENS, (token, ...rest) => {
    const { text, guard, other } = rest.at(-1) as Record<string, string | undefined>
    if (guard) {
      hasAddressRules = true
      return "false"
    }
    if (other || (text && /^"ip[46]"$/.test(text))) isUnknown = true
    return token
  })
  return { policy: changed, hasAddressRules, isUnknown }
}
