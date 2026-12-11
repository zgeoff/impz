# impz documentation

## Architecture

- [Follow a request through impz and find where each part runs and stores its data](./architecture/overview.md).
- [See what a guest, its workload and the host container can reach](./architecture/isolation.md).

### Access

- [See how impd identifies callers, limits their access and checks permissions](./architecture/access/authorization.md).

### Guests

- [Follow an OCI image from pull or build to a running guest with its own identity](./architecture/guests/boot.md).
- [See how impd keeps process, disk and memory state consistent through sleep, wake, fork and restore](./architecture/guests/lifecycle.md).
- [See how impd budgets RAM, admits guests and chooses which imps to sleep](./architecture/guests/memory.md).
- [Follow process output from the guest to attached clients and host logs](./architecture/guests/sessions.md).

### Network

- [Follow an outbound request through the broker as it checks a grant and adds a credential](./architecture/network/guest-credentials.md).
- [See how guest leases tie addresses to routing, DNS, egress rules and the wake proxy](./architecture/network/guest-networking.md).

### State

- [See how clients catch up on committed changes and when they rebuild from a snapshot](./architecture/state/events.md).
- [See how impd records work and retries or undoes it after a crash](./architecture/state/operations.md).

### Storage

- [See how impd seals, shares and reclaims disks and memory on XFS and ZFS](./architecture/storage/artifacts.md).
- [See what a backup captures, how impd records gaps and what a restore can recover](./architecture/storage/backups.md).
- [Follow two hosts as they copy an imp, verify the copy and hand over the right to run it](./architecture/storage/moves.md).

## Decisions

- [Read why every guest sees the same inside address](./decisions/0001-every-guest-sees-the-same-address.md).
- [Read why `imp-net` enforces guest network policy on macOS](./decisions/0002-imp-net-enforces-guest-policy-on-macos.md).
- [Read why the Pulumi provider is written in TypeScript](./decisions/0003-pulumi-provider-in-typescript.md).
- [Read why a GitHub App role is a secret and a grant names only repos](./decisions/0004-github-app-roles-are-secrets.md).

## Design

- [See how the same VM lifecycle code will run on Firecracker and Virtualization.framework](./design/vm-runtime.md).

### macOS

- [See how impd and its helpers will run on macOS](./design/macos/README.md).
- [See how impd will clone disks and store saved VM memory on APFS](./design/macos/apfs-storage.md).
- [See how impd will account for guest RAM, sample CPU and detect idle guests on macOS](./design/macos/host-resources.md).
- [Read how the forwarder will route guest traffic and enforce network rules](./design/macos/imp-net.md).
- [Read how the helper will start, save and restore VMs with Virtualization.framework](./design/macos/vz-runner.md).

### Spikes

- [Find what the macOS VM experiment tested and how to run it](./design/spikes/vz-save-restore/README.md).
- [Check what survived a restore, how long restores took and what remains untested](./design/spikes/vz-save-restore/results.md).

## Guides

- [Set up and check backups, then restore one imp or a whole host](./guides/backups.md).
- [Run commands from the CLI or TypeScript client, reconnect to sessions and read their logs](./guides/client.md).
- [Build a coding imp, let it use host credentials and scan the image before sharing it](./guides/coder.md).
- [Give an imp access to a service through a credential held on the host](./guides/connectors.md).
- [Choose a host for an imp, list imps across hosts and move an imp](./guides/hosts.md).
- [Set up wildcard HTTPS on your own domain and check DNS or certificate failures](./guides/https.md).
- [Pull or build an image, make a template from an imp and roll out a new image version](./guides/images.md).
- [Verify which imp called your service and rotate the keys your service trusts](./guides/imp-identity.md).
- [Install a host, connect the CLI, open the dashboard and change host settings](./guides/install.md).
- [Hold an imp awake and check why impd refused a lease for lack of RAM](./guides/leases.md).
- [Connect an agent over stdio or HTTP and give it access to the imps it needs](./guides/mcp.md).
- [Join imps to a private network and check that they can reach each other](./guides/networks.md).
- [Install the NixOS module, change host settings and enable Tailscale](./guides/nixos.md).
- [Restart or upgrade a host, clean up storage, limit CPU and inspect events and telemetry](./guides/operations.md).
- [Start a service in an imp and check its status and logs](./guides/services.md).
- [Connect over SSH, copy files and forward a port in either direction](./guides/ssh.md).
- [Join the host to your tailnet and reach imps there by name](./guides/tailscale.md).
- [Grant scoped access with tokens or tailnet identity rules](./guides/tokens.md).

## Reference

- [Look up the messages impd and the guest agent exchange](./reference/agent-protocol.md).

## Runbooks

- [Set up a worktree, run checks and benchmarks, or reproduce a CI failure](./runbooks/development.md).
- [Set up the end-to-end test tailnet, check isolation or replace its OAuth client](./runbooks/e2e-tailnet.md).
- [Build and check the guest kernel or smoke-test an arm64 guest](./runbooks/kernel.md).
- [Ship a release, recover from failed release jobs and verify the Pulumi release](./runbooks/releasing.md).
