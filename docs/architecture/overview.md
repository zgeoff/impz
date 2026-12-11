# imp architecture

You get a Linux computer with root access and its own kernel, and you can run Docker on it. Each
computer, called an imp, runs as a Firecracker microVM. The host daemon, `impd`, keeps the imp's
identity and disk across stops and starts. When an imp sleeps, impd saves the VM's memory for the
next wake and releases its RAM reservation.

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

Inside the VM, the guest agent runs commands and handles file operations for impd. The daemon
reaches the guest agent over vsock, a socket between the host and guest that works independently of
guest IP routing. The wake proxy accepts traffic for a published service and connects to the
workload once the guest is up.

## Requests to an imp

The CLI and the dashboard at `/ui/` use `/rpc` for control calls and `/exec` for command and
attachment streams. The `/mcp` endpoint calls the same handlers with the caller's authority. Check
authorization at the handler and stream boundaries so the checks still run if you hide a tool or
change a client. Resolve the imp under the caller's grant and use the imp's ID throughout the
operation so an imp with the same name cannot take over a pending write or exec ticket. See
[authorization](access/authorization.md).

While the VM sleeps, impd can answer metadata reads from host state. If an exec request needs to
wake the imp, impd waits for the lifecycle service before sending the command to the guest agent and
streaming output back. The lifecycle service can resume a guest from saved memory. When it cold
boots a guest, including as a fallback during wake, it starts a fresh guest. Check memory admission
before starting or resuming a VM so requests cannot bypass the host's RAM budget. See
[guest lifecycle](guests/lifecycle.md) and [memory admission](guests/memory.md).

A named session can outlive the user's connection. Keep session and connection lifetimes separate
when you change how clients reconnect or how timeouts work. Resume attachments by offset when
supported. See [guest sessions](guests/sessions.md).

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

The Linux release runs under systemd in a rootful Podman container. When you replace the container,
imp state stays on the data mount. The API and wake proxy port mappings are bound to loopback. If
you configure a tailnet, impd can serve traffic over Tailscale. On the public listener, `/mcp`
requires an OAuth access token and refuses imp tokens. If you enable the SSH gateway, it checks
access before asking the lifecycle service to start or resume the guest. Keep configured host jails
and the guest workload container in place when you change mounts, devices, or process privileges.
See [isolation](isolation.md).

The imp's slot and address are in its guest network lease. Tie the route to the imp you resolved so
the wake proxy sends the request to the right guest. For outgoing traffic, the credential broker
identifies the imp by its lease and checks the imp's grant before using a host-held credential
upstream. See [guest networking](network/guest-networking.md) and
[guest credentials](network/guest-credentials.md).

## Host state and stored bytes

SQLite holds imp identities and state, image and checkpoint records, leases and move tickets, access
grants and audit records. SQLite also holds the operation journal and event log. Use the operation
journal to record work before and after it affects processes, disks, or peers so impd can recover
interrupted work and reconcile what the host still holds. Write events for tracked state changes in
the same transaction as the changes so readers see committed state. After a cursor reset, readers
get a fresh snapshot from the event API. See [operations](state/operations.md) and
[events](state/events.md).

The bytes behind those records are on the host filesystem and storage backend. On XFS or ZFS, impd
keeps writable guest disks and stores sets of disk or snapshot parts as artifacts it can share. Keep
an artifact's bytes available while another database record references it. Session logs, broker
credential values, and the host's signing key are stored in files on the host. The daemon refuses to
start if it detects a different backend for the data directory. See
[artifacts](storage/artifacts.md).

If you configure a restic repository, it stores disk copies with a manifest. You can use the
manifest to see what the backup captured and what it deliberately excluded. The repository can hold
a scrubbed SQLite copy. See [backups](storage/backups.md).

You can get images for guest disks from OCI registries and use registries to hold published artifact
sets. For a host-to-host move, the destination stages the imp under a ticket before taking over the
right to run it. Preserve the handover even if the destination has the bytes. See
[guest boot](guests/boot.md) and [moves](storage/moves.md).
