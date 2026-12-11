# imp architecture

The user gets a Linux computer with root access, its own kernel, and the ability to run Docker. Each
computer, called an imp, runs as a Firecracker microVM. The host daemon, `impd`, keeps the imp's
identity and disk across stops and starts. When an imp sleeps, impd saves its memory for the next
wake and releases the VM's RAM reservation.

```mermaid
flowchart LR
    Client["CLI or browser dashboard"] --> Control["impd control API and exec"]
    MCP["MCP client"] --> Tools["impd MCP endpoint"]
    Tools --> Control
    Control --> State["Host state"]
    Control --> Runtime["Guest lifecycle"]
    Traffic["Published service traffic"] --> Proxy["impd wake proxy"]
    Proxy --> Runtime
    Runtime --> VM["Firecracker VM"]
    Control <-->|vsock| Agent["Guest agent"]
    VM --- Agent
    Agent --> Workload["Guest workload"]
    Proxy -->|guest network| Workload
```

The guest agent runs inside the VM and executes commands and file operations on behalf of impd. The
daemon reaches it over vsock, a socket between the host and guest that works independently of guest
IP routing. The wake proxy accepts traffic for a published service and opens the connection to the
workload once the guest is up.

## Requests to an imp

The CLI and the dashboard at `/ui/` use `/rpc` for control calls and `/exec` for command and
attachment streams. The `/mcp` endpoint passes the caller's authority into the same handlers. Keep
authorization at the handler and stream boundaries so hiding a tool or changing a client leaves the
check in place. Resolve an imp under the caller's grant and carry its ID through the operation so a
replacement under the same name cannot inherit a pending write or exec ticket. See
[authorization](access/authorization.md).

Metadata reads can answer from host state while the VM sleeps. An exec request that needs to wake
the imp waits for the lifecycle service before it can send the command to the guest agent and stream
output back. A wake can resume from saved memory. A cold boot starts a fresh guest, including when a
wake falls back. Keep admission in the path to starting or resuming a VM so a request cannot bypass
the host's RAM budget. See [guest lifecycle](guests/lifecycle.md) and
[memory admission](guests/memory.md).

A named session can outlive the user's connection. Keep session and connection lifetimes separate
when you change reconnects or timeouts, and resume attachments by offset when supported. See
[guest sessions](guests/sessions.md).

## Host and guest processes

```mermaid
flowchart LR
    Clients["Clients"] --> Daemon["impd"]
    Peer["Peer impd"] <-->|signed move requests| Daemon
    subgraph Host["Linux host"]
        subgraph Container["Rootful Podman host container"]
            Daemon
            Tail["Optional tailscaled"] --> Daemon
            Daemon -->|Firecracker control socket| FC["Firecracker process (jailed by default)"]
            Daemon -->|vsock| Agent["Guest agent inside the VM"]
            FC --- Agent
        end
        FC --> KVM["Host KVM"]
        Daemon --> Disk["Persistent host storage"]
        FC --> Disk
    end
```

The Linux release runs under systemd in a rootful Podman container. The data mount keeps imp state
across container replacement. The deployment binds the API and wake proxy port mappings to loopback.
With a tailnet configured, impd can serve traffic over Tailscale. On the public listener, `/mcp`
requires an OAuth access token and refuses imp tokens. The SSH gateway, when enabled, checks access
before asking the lifecycle service to start or resume the guest. Keep configured host jails and the
guest workload container in place when you change mounts, devices, or process privileges. See
[isolation](isolation.md).

The guest network lease records the imp's slot and address. Keep the route tied to the resolved imp
so the wake proxy cannot send a request for one guest to another. On egress, the credential broker
uses the lease to identify the imp and checks its grant before applying a host-held credential
upstream. See [guest networking](network/guest-networking.md) and
[guest credentials](network/guest-credentials.md).

## Host state and stored bytes

SQLite holds imp identities and state, image and checkpoint records, leases and move tickets, access
grants and audit records. It also holds the operation journal and event log. Record durable work
around effects on processes, disks, and peers so impd can recover interrupted work and reconcile
what the host still holds. Write events for tracked state changes in the same transaction as the
changes so readers see committed state. The event API supplies a fresh snapshot after a cursor
reset. See [operations](state/operations.md) and [events](state/events.md).

The host filesystem and storage backend hold the bytes behind those records. On XFS or ZFS, impd
keeps writable guest disks and artifacts, which are stored sets of disk or snapshot parts that impd
can hold and share. Keep artifact bytes available while another database record holds the artifact.
The host keeps session logs, broker credential values, and its signing key in files. The daemon
refuses to start if it detects a different backend for the data directory. See
[artifacts](storage/artifacts.md).

A configured restic repository keeps disk copies with a manifest that records what the backup
captured and deliberately excluded. The repository can hold a scrubbed SQLite copy. See
[backups](storage/backups.md).

OCI registries can supply images for guest disks and hold published artifact sets. For a
host-to-host move, the destination stages the imp under a ticket before taking over the right to run
it. Preserve the handover even when the destination already has the bytes. See
[guest boot](guests/boot.md) and [moves](storage/moves.md).
