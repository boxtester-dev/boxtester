# OpenShell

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
