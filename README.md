<div align="center">
  <h1>impz</h1>

  <p>
    <a href="./docs/README.md">Documentation</a> •
    <a href="./docs/guides/install.md#change-host-settings">Host settings</a> •
    <a href="./docs/architecture/overview.md">Architecture</a>
  </p>
</div>

**impz** gives you small Linux computers that stay yours. Each one, an imp, is a Firecracker microVM
with real root, its own kernel and Docker inside. It boots in under a second, and its disk keeps
everything you put there.

Imps are heavily inspired by Fly.io's wonderful [Sprites](https://fly.io/sprites/). If you want
something more polished or out-of-the-box, check them out.

## Why imps?

When an imp sits idle, it goes to sleep: its memory goes to disk and its RAM goes back to the host.
The next request to its URL wakes it in about a tenth of a second, with every process still running.
Checkpoint it before you let an agent loose, roll it back when the agent makes a mess, or fork it
and try two things at once.

## Install

Run `deploy/bootstrap.sh` from a release on a Linux host with `/dev/kvm`, or use the
[NixOS module](./docs/guides/nixos.md). Then install the CLI on your own machine:

```sh
curl -fsSL --retry 5 https://raw.githubusercontent.com/zgeoff/impz/main/install.sh | sh
impz login https://imp.example.ts.net

impz create box
impz console box
impz checkpoints create box clean
impz checkpoints restore box clean
```

Most commands print JSON, so a script or an agent can read them. Add `--human` for tables and
sentences.

Read the [install guide](./docs/guides/install.md) for the host, Tailscale and the token.

## Features

- **[A RAM budget](./docs/architecture/guests/memory.md):** when the host runs short, the imps you
  touched least go to sleep first.
- **[Any OCI image](./docs/guides/images.md):** pull one from a registry, or build your own in a
  throwaway imp.
- **[Keys stay on the host](./docs/guides/connectors.md):** connectors add your API tokens on the
  way out, so an agent inside an imp never sees them.
- **[Egress rules](./docs/guides/networks.md):** decide what each imp may reach, and put imps on
  private networks together.
- **[A URL for every imp](./docs/guides/tailscale.md):** on your tailnet, or over
  [HTTPS](./docs/guides/https.md) on your own domain.
- **[Built for agents](./docs/guides/mcp.md):** an MCP server, a typed client on npm, and a
  [dashboard](./docs/guides/install.md#open-the-dashboard).

## Documentation

Read [docs/](./docs/README.md) for the architecture, the guides and development.
