# impz documentation

## Architecture

- [Follow a request through impz and find where each part runs and stores its data](./architecture/overview.md).
- [What a guest, its workload and the host container can reach](./architecture/isolation.md).

### Access

- [How impd identifies callers, limits their access and checks permissions](./architecture/access/authorization.md).

### Guests

- [Follow an OCI image from pull or build to a running guest with its own identity](./architecture/guests/boot.md).
- [How impd keeps process, disk and memory state consistent through sleep, wake, fork and restore](./architecture/guests/lifecycle.md).
- [How impd budgets RAM, admits guests and chooses which imps to put to sleep](./architecture/guests/memory.md).
- [Follow process output from the guest to attached clients and host logs](./architecture/guests/sessions.md).

### Network

- [Follow an outbound request through the broker as it checks a grant and adds a credential](./architecture/network/guest-credentials.md).
- [How the host uses guest leases to link addresses with routing, DNS, egress rules and the wake proxy](./architecture/network/guest-networking.md).

### State

- [How clients catch up on committed changes and when they rebuild from a snapshot](./architecture/state/events.md).
- [How impd records work and retries or undoes it after a crash](./architecture/state/operations.md).

### Storage

- [How impd seals, shares and reclaims disks and memory on XFS and ZFS](./architecture/storage/artifacts.md).
- [What impd backs up, how it records gaps and what you can restore](./architecture/storage/backups.md).
- [Follow two hosts as they copy an imp, verify the copy and hand over the right to run it](./architecture/storage/moves.md).

## Decisions

- [Why every guest sees the same inside address](./decisions/0001-every-guest-sees-the-same-address.md).
- [Why `imp-net` enforces guest network policy on macOS](./decisions/0002-imp-net-enforces-guest-policy-on-macos.md).
- [Why we wrote the Pulumi provider in TypeScript](./decisions/0003-pulumi-provider-in-typescript.md).
- [Why we store a GitHub App role as a secret and name only an owner's repos in a grant](./decisions/0004-github-app-roles-are-secrets.md).

## Design

- [What the impd redesign must achieve, and the tests that decide each of its claims](./design/target.md).
- [Follow a request through the redesigned impd, write a feature for it and find the page that settles a question](./design/overview.md).
- [What the core asks of the drivers for VMs, disks, the network and the host](./design/core/drivers.md).

### macOS

- [How impd and its helpers will run on macOS](./design/macos/README.md).
- [How impd will clone disks and store saved VM memory on APFS](./design/macos/apfs-storage.md).
- [How impd will account for guest RAM, sample CPU and detect idle guests on macOS](./design/macos/host-resources.md).
- [How the forwarder will route guest traffic and enforce network rules](./design/macos/imp-net.md).
- [How the helper will start, save and restore VMs with Virtualization.framework](./design/macos/vz-runner.md).

### Spikes

- [What the macOS VM experiment tested and how to run it](./design/spikes/vz-save-restore/README.md).
- [What survived a restore, how long restores took and what remains untested](./design/spikes/vz-save-restore/results.md).

## Reference

- [Look up the messages impd and the guest agent exchange](./reference/agent-protocol.md).

## Runbooks

- [Set up a worktree, run checks and benchmarks, or reproduce a CI failure](./runbooks/development.md).
- [Set up the end-to-end test tailnet, check isolation or replace its OAuth client](./runbooks/e2e-tailnet.md).
