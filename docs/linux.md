# On Linux

A sandbox needs user namespaces. When the machine does not permit them, every check is "without an answer", and the run
fails. In Docker, these options permit them:

```bash
docker run --security-opt seccomp=unconfined --security-opt systempaths=unconfined ...
```

They remove protections from the container, so use them only for a container that runs these tests. Ubuntu 24.04 outside
Docker can also block user namespaces with AppArmor. The README of SRT has the setting for that.

The same settings can give another result than on macOS. So run the tests on the system where your agent runs.
