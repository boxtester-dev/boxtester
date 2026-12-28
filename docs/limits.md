# Limits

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
