# Credentials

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
