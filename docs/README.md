<div align="center">
  <h1>impz documentation</h1>

  <p>How impz is built, how to use it, and how to develop and release it.</p>

  <p>
    <a href="./architecture/overview.md">Architecture</a> •
    <a href="#guides">Guides</a> •
    <a href="#runbooks">Runbooks</a> •
    <a href="../AGENTS.md">Agent Guidelines</a>
  </p>
</div>

## Architecture

- [Overview](./architecture/overview.md) — Follow a request through impz and find where the parts
  run, where they store data, and which rules they share.
- [Guest boot](./architecture/guests/boot.md) — See how OCI pulls and builds become guest disks, how
  the agent starts the workload, and how a boot template takes on the imp’s identity.
- [Imp lifecycle](./architecture/guests/lifecycle.md) — See how impd keeps an imp's state,
  processes, disks, and saved memory in sync through sleep, wake, fork, rollback, and restart.
- [Guest memory](./architecture/guests/memory.md) — See how impd accounts for RAM, admits guests,
  chooses which imps to sleep, and changes memory with the guest.
- [Sessions](./architecture/guests/sessions.md) — Follow output from a guest process to attached
  clients and host logs, and see how to resume reading it.
- [Durable operations](./architecture/state/operations.md) — See how impd records work that changes
  external state, retries or undoes it after a crash, and checks what still needs repair.
- [Imp events](./architecture/state/events.md) — See how services and clients receive committed
  changes and when they rebuild from current state.
- [Saved disks and memory](./architecture/storage/artifacts.md) — See how impd publishes, seals,
  shares, and reclaims disks and memory on XFS and ZFS.
- [Backups](./architecture/storage/backups.md) — See how impd pairs database metadata with disk
  copies, records gaps, and restores the data it captured.
- [Moves between hosts](./architecture/storage/moves.md) — Follow two hosts as they stage a move,
  verify the copy, and hand over the right to run an imp.
- [Authorization](./architecture/access/authorization.md) — See how impd identifies callers, limits
  their access, and checks permissions again on writes and open connections.
- [Guest networking](./architecture/network/guest-networking.md) — See how impd uses guest leases to
  tie addresses to routing, DNS, egress policy, and proxies that wake imps.
- [Guest credentials](./architecture/network/guest-credentials.md) — Follow an outbound request as
  the broker matches it to a guest grant and adds the credential held on the host.
- [Imp isolation](./architecture/isolation.md) — Find out what the host and guest containers can
  reach and how impd uses the Firecracker jail, per-imp users, and cgroups.

## Guides

How to install, run and use impz.

- [Install](./guides/install.md) — what impz needs, a dev instance, a server bootstrap and the
  release image
- [NixOS](./guides/nixos.md) — the NixOS module, what it sets, the env file and the Tailscale key
- [Configuration](./guides/configuration.md) — every variable for impd, the host container, the dev
  instance and the CLI
- [The CLI](./guides/cli.md) — every command, sizes, exit codes and the console
- [Images](./guides/images.md) — the shipped images, what a guest takes from an image, and your own
- [A coding imp](./guides/coder.md) — the coder image, its credentials, and checking an image for
  secrets
- [Services and logs](./guides/services.md) — the processes an imp keeps running, and their logs
- [Templates](./guides/templates.md) — an image made from an imp's disk, and what each copy gets of
  its own
- [Backups](./guides/backups.md) — backups, restores, a whole-host restore and the repository's
  safety
- [More than one host](./guides/hosts.md) — placing imps, listing every host, and moving an imp
- [Credential connectors](./guides/connectors.md) — secrets and grants, and how the broker adds a
  token to a request
- [Imp identity for services](./guides/imp-identity.md) — the issuer, `--identity`, the key set and
  what a service checks
- [Tokens and identities](./guides/tokens.md) — scopes, imp patterns, tokens and tailnet identity
- [Leases and holds](./guides/leases.md) — who holds an imp awake, and what a RAM refusal names
- [Private networks](./guides/networks.md) — which imps reach which, and their internal names
- [Tailscale](./guides/tailscale.md) — the tailnet node, the ACL, keys, HTTPS and DNS
- [HTTPS on your own domain](./guides/https.md) — the wildcard certificate, its renewal and the DNS
  records
- [SSH](./guides/ssh.md) — `ssh box@imp`, keys, and what the gateway supports
- [Benchmarks](./guides/bench.md) — `impz bench`, its scenarios and report, and comparing two builds
- [Copying files](./guides/cp.md) — `impz cp` into and out of an imp
- [Reverse forwards](./guides/reverse-forwards.md) — a port in an imp that reaches one on your
  machine
- [Session logs](./guides/session-logs.md) — a session's output kept on the host, and how to read it
- [MCP server](./guides/mcp.md) — the tools a coding agent gets, and the guard on them
- [The TypeScript client](./guides/client.md) — streaming, sessions and resume, errors, features and
  the version check
- [Testing against impd](./guides/testing-impd.md) — what the test impd's stand-in guest copies of
  the real guest agent
- [Dashboard](./guides/dashboard.md) — the web dashboard, its login, and how to build it
- [Events, audit and telemetry](./guides/events.md) — the event stream, the audit log and
  OpenTelemetry
- [CPU limits and resource use](./guides/cpu-limits.md) — CPU limits and weights, and what impd
  samples
- [Operations](./guides/operations.md) — restarts, the RAM budget, logs, checks and troubleshooting

## Runbooks

- [Development](./runbooks/development.md) — the checks, the end-to-end harness, worktree dev
  instances, git hooks, CI and the branch rules
- [The e2e tailnet](./runbooks/e2e-tailnet.md) — the Headscale tailnet each e2e run starts, the test
  tailnet of the names suite, and the tag, OAuth client and vault impz owns on the production
  tailnet
- [Releasing](./runbooks/releasing.md) — what release-please and the release jobs of the main run
  do, and the steps they leave to you
- [The guest kernel](./runbooks/kernel.md) — building the kernel, its pinned version, and checking
  its config

## Reference

- [The agent protocol](./reference/agent-protocol.md) — every message impd and the guest agent
  exchange, generated from the protocol's schema
