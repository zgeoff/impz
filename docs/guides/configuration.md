# Configuration

Look up an environment variable here when you run an imp host, the dev instance or the CLI. Find it
in the section for what reads it, set it (on a server, in the env file, or in
`services.imp.settings` on NixOS), and restart what reads it.

impd, the host container scripts, the deploy files, the dev instance and the CLI each read their
settings from environment variables, and each has a section below. The variables that the deploy
scripts and the NixOS module set for themselves are in [Not covered here](#not-covered-here). The
environment alone sets them. The CLI keeps only its saved hosts and their tokens in files
([CLI](#cli)). A server keeps the variables in an env file, `/etc/imp/imp-host.env`
([`deploy/imp-host.env.example`](../../deploy/imp-host.env.example)), which the systemd unit passes
to the container. The [NixOS module](./nixos.md#the-env-file) writes its env file to tmpfs and
mounts it into the container instead. An empty variable counts as unset.

## impd

impd reads these when it starts (`packages/daemon/src/config.ts`). A bad value stops impd with an
error.

| Variable                             | Default                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IMP_DATA_DIR`                       | `/var/lib/imp`                            | The data directory ([host storage](../architecture/overview.md#host-state-and-stored-bytes)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IMP_API_PORT`                       | `7070`                                    | The control API: `/rpc`, `/exec`, `/health` and the dashboard.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_PROXY_PORT`                     | `7080`                                    | The wake proxy with Host-header routing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_PORT_BASE`                      | `20000`                                   | The first per-imp proxy port; slot `n` gets `IMP_PORT_BASE + n`. impd refuses an API or proxy port inside the imp ports.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_SSH_PORT`                       | `22`                                      | The [SSH gateway](./ssh.md), on IPv4 in the container's namespace. `0` turns it off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMP_SSH_AUTHORIZED_KEYS`            | `true`                                    | `false`: keys in `<data>/ssh/authorized_keys` log in nowhere; only [keys bound to tokens](./ssh.md#keys-bound-to-tokens) do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `IMP_BROKER_PORT`                    | `7081`                                    | The credential broker on every guest's gateway ([connectors](./connectors.md)). Only guests reach it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_HOST_TCP_PORTS`                 | none                                      | TCP ports that a listener in the host container's network namespace opens to guests, comma-separated, such as `9418,8080`. Only guests reach them: every other interface drops them, over IPv4 and IPv6. impd listens on none of them, and refuses a duplicate, a port outside 1 to 65535, and the broker's port and the resolver's port.                                                                                                                                                                                                                                                         |
| `IMP_IDENTITY_ISSUER`                | none                                      | The issuer name in the [imp identity](./imp-identity.md) tokens the broker adds. Unset turns identity off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `IMP_EGRESS_DNS_PORT`                | `7053`                                    | The egress resolver on every guest's gateway ([egress](../architecture/network/guest-networking.md#egress-and-dns)). Only guests reach it.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `IMP_BROKER_TEST_UPSTREAMS`          | none                                      | Tests only: a file of fake upstreams for granted hosts ([development](../runbooks/development.md#end-to-end-tests)). impd logs each load.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_RAM_BUDGET_MIB`                 | `16384`                                   | The RAM budget for awake imps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_PRIORITY_RAM_MIB`               | none                                      | The RAM of the budget kept for priority imps ([priority imps](../architecture/guests/memory.md#huge-pages-and-priority-ram)). impd refuses to start when it is not below `IMP_RAM_BUDGET_MIB`, or is set without `IMP_PRIORITY_IMPS`.                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_PRIORITY_IMPS`                  | none                                      | The priority imps: a comma-separated list of imp names, with `*` for any run of characters, such as `chat-*,ops`. impd refuses to start when it is set without `IMP_PRIORITY_RAM_MIB`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IMP_PRIORITY_ORDINARY_RAM_MIB`      | `IMP_PRIORITY_RAM_MIB`                    | The part of `IMP_PRIORITY_RAM_MIB` kept in the budget less the huge page pool ([priority imps](../architecture/guests/memory.md#huge-pages-and-priority-ram)); 0 keeps none there. impd refuses to start when it is above `IMP_PRIORITY_RAM_MIB`, or is set without the priority imps.                                                                                                                                                                                                                                                                                                            |
| `IMP_IDLE_TIMEOUT_S`                 | `60`                                      | Seconds with no activity before an imp sleeps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_IDLE_CPU_PERCENT`               | `10`                                      | Firecracker CPU, in percent of one core, above which an imp counts as busy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IMP_BOOT_RESERVE_PERCENT`           | `50`                                      | The RAM reserved before a cold boot, as a percentage of the imp's memory (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `IMP_BOOT_TEMPLATES`                 | `true`                                    | A cold boot restores a parked guest of its shape; `false` boots the kernel. Restores need `IMP_GUEST_NETNS=true`; without it impd boots the kernel and logs why ([boot templates](../architecture/guests/boot.md#boot-templates)).                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_MEMORY_FORKS`                   | `true`                                    | `true` lets `imps.fork` take `memory: true`, which forks a running imp with its memory ([memory forks](../design/vm-runtime.md#memory-forks)). It needs `IMP_GUEST_NETNS` and `IMP_JAILER` on, as they are by default; with either off, or with this set to `false`, impd refuses a memory fork.                                                                                                                                                                                                                                                                                                  |
| `IMP_WAKE_RESERVE_MIB`               | `256`                                     | The least RAM reserved before a wake.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_MEMORY_SHRINK_AFTER_S`          | `60`                                      | Seconds an elastic guest could give back a step before impd unplugs it ([elastic memory](../architecture/guests/memory.md#plugging-and-unplugging-memory)).                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IMP_MEMORY_SWAP_IN_MIB_PER_S`       | `0.25`                                    | MiB a second of swap-in, measured over 20 s, above which an elastic guest grows a step; the default is under half the rate one build imp averaged under memory pressure, and no lightly used guest was measured, so raise it if lightly used guests grow. Any swap-in also holds every shrink of the guest for `IMP_MEMORY_SHRINK_AFTER_S`. `0` turns the grow off ([elastic memory](../architecture/guests/memory.md#plugging-and-unplugging-memory)).                                                                                                                                           |
| `IMP_SLEEP_MIN_GUEST_UPTIME_MS`      | `1500`                                    | A sleep first waits until the guest has been up this long; `0` turns the wait off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_WATCHDOG_TIMEOUT_S`             | `60`                                      | Seconds an agent may stay silent before the [watchdog](../architecture/guests/lifecycle.md#restart-and-adoption) acts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IMP_WATCHDOG_ACTION`                | `report`                                  | What the watchdog does then: `report`, `restart` (boot cold), or `snapshot` (keep the memory, then boot cold).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_DEFAULT_VCPUS`                  | `2`                                       | vCPUs for `impz new` without `--cpus`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IMP_DEFAULT_MEMORY_MIB`             | `2048`                                    | Memory for `impz new` without `--memory`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_DEFAULT_DISK_GIB`               | `32`                                      | Disk for `impz new` without `--disk`; never less than the image's filesystem.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IMP_DISK_RESERVE_GIB`               | 5 % of the disk, at least 5               | Free space no large write may take: sleeps, image builds and uploads that would cut into it fail with `DISK_FULL`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_CHECKPOINT_MAX_COUNT`           | `64`                                      | The most checkpoints one imp holds; a create past it fails with `CHECKPOINT_BUDGET_EXCEEDED` before it captures anything. `0` turns the limit off.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_CHECKPOINT_MAX_BYTES`           | `1099511627776` (1 TiB)                   | The most disk one imp's checkpoints may stand for, summed over each checkpoint's disk size (32 checkpoints of a default 32 GiB disk); a create past it fails with `CHECKPOINT_BUDGET_EXCEEDED`. `0` turns the limit off.                                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_DEFAULT_IMAGE`                  | `base`                                    | The image for `impz new` without `--image`. `ubuntu` is used until one by this name exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IMP_BUILD_CONTEXT_MAX_MIB`          | `1024`                                    | The largest build context `impz image build` may upload ([images](./images.md#build-an-image)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `IMP_SESSION_LOG_MAX_MIB`            | `16`                                      | One session generation's log; it keeps at least half, the newest ([session logs](./session-logs.md#what-is-kept)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_SESSION_LOG_IMP_MAX_MIB`        | `64`                                      | All of one imp's session logs; ended ones go first ([session logs](./session-logs.md#what-is-kept)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMP_SESSION_LOG_IMP_MAX_LIVE`       | `8`                                       | Live session logs per imp; a session past it runs unlogged ([session logs](./session-logs.md#what-is-kept)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `IMP_SESSION_LOG_MAX_AGE_DAYS`       | `7`                                       | How long an ended session log stays ([session logs](./session-logs.md#what-is-kept)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_BUILD_MEMORY_MIB`               | `2048`                                    | The memory of each builder imp, the throwaway imp that runs one image add or build ([builds](./images.md#isolated-builds)). With `IMP_BUILD_MAX_MEMORY_MIB` set, the memory a builder boots with.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `IMP_BUILD_MAX_MEMORY_MIB`           | none                                      | When set, impd boots each builder imp elastic, growing from `IMP_BUILD_MEMORY_MIB` up to `IMP_BUILD_MAX_MEMORY_MIB` ([elastic memory](../architecture/guests/memory.md#plugging-and-unplugging-memory)), so the huge page pool never limits a build. A builder takes no pool pages: its cold boot runs on transparent huge pages unless `IMP_ELASTIC_TRANSPARENT_HUGE_PAGES` is `off`. Unset, impd boots each builder at the fixed `IMP_BUILD_MEMORY_MIB`. impd refuses to start when `IMP_BUILD_MAX_MEMORY_MIB` is not above `IMP_BUILD_MEMORY_MIB`, or is more than 4 × `IMP_BUILD_MEMORY_MIB`. |
| `IMP_BUILD_DISK_GIB`                 | `20`                                      | Each builder imp's disk; a build that fills it fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_BUILD_IMAGE_MAX_MIB`            | `8192`                                    | The largest filesystem a build's export may stream out of its builder, and may take on disk.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `IMP_BUILD_IMAGE_MAX_FILES`          | `1000000`                                 | The most entries (files, directories, links) a build's export may hold; `tar` counts them as impd streams the export to disk.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IMP_BUILD_IMAGE`                    | `ghcr.io/zgeoff/imp-base:7.15.0@sha256:…` | The builders' image, by digest; impd adds it as the image `imp-builder`, a name no client may take, fetched from its registry with no Docker engine.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMP_IMAGE_EVICT_HIGH_PERCENT`       | none                                      | How full, in percent, the space of `IMP_DATA_DIR` gets before impd evicts unused images after an image add or build; set with the low mark, or neither ([evict images](./images.md#evict-images-under-storage-pressure)).                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_IMAGE_EVICT_LOW_PERCENT`        | none                                      | The usage, in percent and below the high mark, that an eviction brings the space of `IMP_DATA_DIR` under.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_KSM`                            | none                                      | `1` lets KSM merge identical guest pages: Firecracker, or the jailer that execs it, starts through `ksm-exec`; `0` or unset is off. Linux 6.10 or later; a single-owner trade-off ([KSM](../architecture/guests/memory.md#ram-charges)).                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_KSM_HEADROOM_PERCENT`           | `100`                                     | With `IMP_KSM` (read only then): the share of what KSM saves in the awake VMs that the governor keeps free. 100 is safe; lower fits more imps.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_KSM_EXEC`                       | `ksm-exec`                                | With `IMP_KSM`: the wrapper Firecracker, or the jailer, starts through. It runs outside the jail, so the chroot needs no copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_HUGE_PAGES`                     | `off`                                     | `2M` backs each imp of fixed memory with the host's pool of huge pages, and restores and wakes it through a page handler; `off` keeps every imp on ordinary pages. The host must reserve the pool ([huge pages](#huge-pages)).                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_ELASTIC_TRANSPARENT_HUGE_PAGES` | `on`                                      | `on` backs each elastic imp's cold boot with the host's transparent huge pages, whether or not `IMP_HUGE_PAGES` is on; `off` keeps it on ordinary pages. A wake restores from the memory file on ordinary pages either way ([transparent huge pages](../architecture/guests/memory.md#huge-pages-and-priority-ram)).                                                                                                                                                                                                                                                                              |
| `IMP_UFFD_HANDLER`                   | `uffd-handler`                            | With `IMP_HUGE_PAGES=2M`: the page handler impd starts for each restore and wake.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `IMP_WARM_CAP_MIB`                   | `2048`                                    | With `IMP_HUGE_PAGES=2M`: impd reads the blocks that a slept imp's last wake served into RAM for its next wake, in the order of their first fault, until the next block would pass this many MiB. With no record of them, it reads the whole memory file's data blocks when they total this many MiB or fewer.                                                                                                                                                                                                                                                                                    |
| `IMP_STORAGE_BACKEND`                | `xfs`                                     | `xfs` or `zfs` ([host storage](../architecture/overview.md#host-state-and-stored-bytes)). impd refuses a data dir the other backend wrote.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `IMP_ZFS_ROOT`                       | none                                      | With `zfs`: the dataset mounted on `IMP_DATA_DIR`, such as `tank/imp`. Needed then.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `IMP_ZFS_ALLOW_UIOMOVE_BUG`          | `0`                                       | With `zfs`: `1` starts impd on a module with the zfs_uiomove bug, with a warning, where impd refuses it otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_DNS`                            | `1.1.1.1,8.8.8.8`                         | Guest DNS servers, comma-separated IPv4 addresses; also the egress resolver's upstreams.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_EGRESS_DENY`                    | none                                      | More addresses no `public` imp reaches: comma-separated IPv4 or IPv6 addresses and CIDRs. List each host address that `IMP_HOST_ADDRESSES` misses; impd cannot see them ([public](../architecture/network/guest-networking.md#egress-and-dns)). `IMP_PUBLIC_IP` is always in it.                                                                                                                                                                                                                                                                                                                  |
| `IMP_HOST_ADDRESSES`                 | none                                      | The host's own addresses with their prefixes: no `public` imp reaches those networks. `deploy/imp-host.service` and the NixOS module write it at each start from `ip -o addr show scope global`; set `IMP_EGRESS_DENY` instead.                                                                                                                                                                                                                                                                                                                                                                   |
| `IMP_SUBNET`                         | `10.66.0.0/16`                            | The pool for guest /30s. The last per-imp port, `IMP_PORT_BASE` plus the slot count minus 1, must not pass 65535. It must not overlap `100.64.0.0/10`.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IMP_SUBNET6`                        | `auto`                                    | IPv6: `auto`, a /64 or `off` ([IPv6](../architecture/network/guest-networking.md#inside-link-and-outside-addresses)). `auto` needs IPv6 on the container's network ([IPv6](./install.md#ipv6)).                                                                                                                                                                                                                                                                                                                                                                                                   |
| `IMP_FIRECRACKER_BIN`                | `firecracker`                             | The Firecracker binary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `IMP_GUEST_NETNS`                    | `true`                                    | Run each guest in a network namespace of its own, with the namespace's firewall between the guest and the host ([a guest's namespace](../architecture/network/guest-networking.md#inside-link-and-outside-addresses)). Set it `false` to run guests on host taps instead; impd then refuses to start while a guest still holds a namespace. While it is `true`, impd refuses an `IMP_SUBNET` that holds `169.254.0.1` or `169.254.0.2`, and port 53 for `IMP_BROKER_PORT` or in `IMP_HOST_TCP_PORTS`.                                                                                             |
| `IMP_JAILER`                         | `true`                                    | Run each VM under Firecracker's jailer: a chroot, its own uid, seccomp. Needs cgroup delegation ([the jailer](../architecture/isolation.md#firecracker-jail)).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IMP_JAILER_BIN`                     | `jailer`                                  | The jailer binary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `IMP_KERNEL`                         | none                                      | The guest kernel to copy into `<data>/system/vmlinux` on start. The release image sets its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `IMP_SYSTEM_DRIVE`                   | none                                      | The system drive to copy into `<data>/system/drives/` on start; without it, `<data>/system/imp-system.squashfs`. The release image sets its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TAILSCALE_AUTHKEY`                  | none                                      | When it or `IMP_TAILSCALE_NODE=1` is set, the host is on the tailnet, and impd reports tailnet URLs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMP_TAILSCALE_NODE`                 | none                                      | `1` when the entrypoint started `tailscaled` from saved node state, with no key. The entrypoint sets it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `IMP_TAILSCALE_HOSTNAME`             | `imp`                                     | The tailnet hostname to ask for.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IMP_TAILNET_NAMES`                  | none                                      | `1` gives each imp a name of its own on the tailnet, as a Tailscale Service ([per-imp names](./tailscale.md#per-imp-names)). Needs the host on the tailnet.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IMP_TAILNET_NAME_PREFIX`            | none                                      | A prefix for every per-imp name, such as `imp-`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IMP_TAILNET_OAUTH_FILE`             | `<data>/tailnet-names/oauth.json`         | The OAuth client for per-imp names: JSON with `clientId` and `clientSecret`, mode 0600.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `IMP_TAILNET_IDENTITIES`             | none                                      | JSON rules that give tailnet members a scope without a token ([tokens](./tokens.md#tailnet-identity)). Unset, every caller needs a token.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_PEER_URL`                       | the tailnet IP and `IMP_API_PORT`         | The URL a source uses to [move](./hosts.md#moves) an imp here. It must name a literal tailnet address; impd refuses to start otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `IMP_ARTIFACT_REGISTRY`              | none                                      | The OCI repository that impd publishes artifact sets to and fetches them from, such as `registry.example/impz/artifacts`. Write a host, an optional port and a lowercase path, with no scheme, tag or digest. Unset, impd has no registry repository. impd reads credentials from the Docker config file that `DOCKER_CONFIG` names, and speaks plain HTTP only to a loopback host.                                                                                                                                                                                                               |
| `IMP_MOVE_SETS`                      | `true`                                    | Whether this host [moves](./hosts.md#moves) imps. Set to `false`, it refuses every move, as the source and as the target, and a sender's open call gets that refusal.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `IMP_MOVE_TEST_CIDR`                 | none                                      | Tests only, with `IMP_E2E=1`: one more private range, /16 or narrower, that moves may come from and go to, off the tailnet ([moves](../architecture/storage/moves.md#tickets-and-staging)). impd logs a warning at start.                                                                                                                                                                                                                                                                                                                                                                         |
| `IMP_BUILD_TEST_REGISTRY`            | none                                      | Tests only, with `IMP_E2E=1`: a registry as `<name>:<port>` that builders may reach at the private address impd resolves the name to at start ([public](../architecture/network/guest-networking.md#egress-and-dns)). impd logs a warning at start.                                                                                                                                                                                                                                                                                                                                               |
| `IMP_BUILD_TEST_REGISTRY_CA`         | none                                      | Tests only, with `IMP_BUILD_TEST_REGISTRY`: the PEM file of that registry's CA, which impd copies into each builder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMP_DASHBOARD_DIR`                  | none                                      | The built files of the [dashboard](./dashboard.md), served at `/ui/`. The release image sets its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Linux 6.7 and later do not set a restored TSC back, so on such a host you can set
`IMP_SLEEP_MIN_GUEST_UPTIME_MS=0`. To confirm it, run `scripts/dev/bench-wake.sh` with that setting
and expect a fast median wake.

For the RAM and idle settings, see [the RAM governor](../architecture/guests/memory.md).

### Huge pages

With `IMP_HUGE_PAGES=2M`, impd runs each imp of fixed memory on the host's pool of 2 MiB pages
([huge pages](../architecture/guests/memory.md#huge-pages-and-priority-ram)). impd never sizes the
pool: the host reserves it, and impd refuses a boot or wake the free pool cannot hold. Pool pages
leave the host's ordinary RAM for good, and KSM cannot merge them. `IMP_RAM_BUDGET_MIB` counts the
pool, so imps that hold no pool pages, such as elastic imps on transparent huge pages, share only
the budget less the pool
([huge pages](../architecture/guests/memory.md#huge-pages-and-priority-ram)). The host needs Linux
6.1 or later, for `/dev/userfaultfd`. The unit, `bootstrap.sh`, `dev.sh` and the NixOS module pass
that device into the container only while `IMP_HUGE_PAGES=2M` is set. Without the device, impd
refuses each boot or wake on huge pages with `PRECONDITION_FAILED`. On NixOS, set `IMP_HUGE_PAGES`
in `services.imp.settings`, never in `environmentFile`, because the module reads the setting to pass
the device.

1. Size the pool to the memory of every 2M imp you expect awake at once, plus the memory of the
   largest imp shape, for a template build on huge pages.
2. Reserve the pool on the host, outside the container. For 8 GiB, which is 4096 pages:

   ```bash
   echo 'vm.nr_hugepages = 4096' | sudo tee /etc/sysctl.d/60-imp-hugepages.conf
   sudo sysctl --system
   ```

   On NixOS, set `boot.kernel.sysctl."vm.nr_hugepages"` instead.

3. Check that the kernel reserved the whole pool:

   ```bash
   grep -E 'HugePages_(Total|Free)' /proc/meminfo
   ```

   Expect `HugePages_Total: 4096`. A host whose memory is fragmented reserves fewer pages; reserve
   them at boot, on the kernel command line with `hugepages=4096`, to get them all.

4. Set `IMP_HUGE_PAGES=2M` in the env file, or on NixOS in `services.imp.settings`, and restart the
   host container (`systemctl restart imp-host`): the device is passed when the container starts.

Keep `IMP_WARM_CAP_MIB` below the page cache that the host has beside the pool and, on ZFS, the ARC.
A warm reads at most that many MiB for each imp, and reads only the blocks that the imp's last wake
served when impd has a record of them.

To turn huge pages off, unset `IMP_HUGE_PAGES` and restart the host container. Each imp that slept
on huge pages wakes on ordinary pages from its memory file.

### Backups

impd backs up to a restic repository when `IMP_BACKUP_REPOSITORY` is set
([backups](../architecture/storage/backups.md)). restic reads the repository's keys from the
environment as well: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for S3, `B2_*` for B2. impd
passes restic those, never the rest of its environment.

| Variable                   | Default                      | Meaning                                                                                                        |
| -------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `IMP_BACKUP_REPOSITORY`    | none                         | A restic repository, such as `s3:https://s3.example.com/bucket/imp`; the bucket must exist. Unset: no backups. |
| `IMP_BACKUP_PASSWORD_FILE` | none                         | The file that holds the repository password. Needed with a repository. Mode 0600; keep a copy off the host.    |
| `IMP_BACKUP_INTERVAL_S`    | `21600`                      | Seconds between scheduled runs.                                                                                |
| `IMP_BACKUP_KEEP`          | `hourly=24,daily=7,weekly=4` | What `forget` keeps; a bucket left out keeps none.                                                             |
| `IMP_BACKUP_FORGET`        | `true`                       | `false` leaves `forget` and `prune` to one other machine, for a bucket that denies impd's key deletes.         |
| `IMP_BACKUP_DATABASE`      | `false`                      | `true` puts impd's database in each backup, for a whole-host restore of tokens, grants and secret names.       |
| `IMP_BACKUP_CPUS`          | `2`                          | restic's `GOMAXPROCS`.                                                                                         |
| `IMP_BACKUP_MEMORY_MIB`    | `512`                        | restic's `GOMEMLIMIT`, a soft limit.                                                                           |

### HTTPS

With `IMP_DOMAIN` set, impd serves every imp at `https://<label>.<domain>` on the tailnet
([HTTPS](./https.md)). Without it, impd ignores the rest of these, and refuses to start when
`IMP_API_HOST` or `IMP_PUBLIC_IP` is set.

| Variable                 | Default        | Meaning                                                                                                                                                                              |
| ------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `IMP_DOMAIN`             | none           | The domain: imps at `<label>.<domain>`, impd's API at `<domain>`.                                                                                                                    |
| `IMP_API_HOST`           | `IMP_DOMAIN`   | The host for impd's API and dashboard, one label below `IMP_DOMAIN`, such as `dash.<domain>` ([HTTPS](./https.md#the-api-on-its-own-host)). Unset, they answer on the domain itself. |
| `IMP_DNS_PROVIDER`       | none           | `cloudflare`, or `challtestsrv` with `IMP_E2E=1` in tests. Needed with `IMP_DOMAIN`.                                                                                                 |
| `IMP_DNS_API_TOKEN`      | none           | The provider's API token; a secret ([HTTPS](./https.md#set-it-up)). Cloudflare needs it or `IMP_DNS_API_TOKEN_FILE`.                                                                 |
| `IMP_DNS_API_TOKEN_FILE` | none           | A file that holds the token, read at each API call, so a new token works without a restart ([HTTPS](./https.md#the-token-in-a-file)). Not with `IMP_DNS_API_TOKEN`.                  |
| `IMP_DNS_API_URL`        | the provider's | The provider's API, https unless on loopback. Needed for `challtestsrv`: its management URL.                                                                                         |
| `IMP_ACME_DIRECTORY`     | Let's Encrypt  | The ACME directory URL. Staging is `https://acme-staging-v02.api.letsencrypt.org/directory`.                                                                                         |
| `IMP_ACME_EMAIL`         | none           | The contact on the ACME account.                                                                                                                                                     |
| `IMP_ACME_CA_FILE`       | none           | A PEM file the ACME server's own TLS chains to, for a test CA such as Pebble.                                                                                                        |
| `IMP_HTTPS_PORT`         | `443`          | The HTTPS port on the tailnet IP and loopback.                                                                                                                                       |
| `IMP_HTTP_PORT`          | `80`           | The port that redirects to HTTPS.                                                                                                                                                    |

[Public imps](./https.md#public-imps) need `IMP_DOMAIN` too. Without `IMP_PUBLIC_IP`, every imp is
tailnet-only and `impz expose` fails.

| Variable                | Default | Meaning                                                                                 |
| ----------------------- | ------- | --------------------------------------------------------------------------------------- |
| `IMP_PUBLIC_IP`         | none    | The host's public IPv4. Each public imp's A record points at it.                        |
| `IMP_PUBLIC_HTTPS_PORT` | `7443`  | The public TLS listener's port in the host container, on every address; publish as 443. |
| `IMP_PUBLIC_HTTP_PORT`  | `7480`  | The public redirect listener's port in the host container; publish as 80.               |

### Public MCP route

With `IMP_MCP_PUBLIC_URL` set, impd serves `/mcp` and its OAuth sign-in to an operator's TLS front
([public route](./mcp.md#public-route)). Without it, no listener starts.

| Variable                       | Default | Meaning                                                                                                                                                          |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IMP_MCP_PUBLIC_URL`           | none    | The bare origin the front serves, such as `https://imp.example.com`: the OAuth issuer, and `<origin>/mcp` the resource. http only on a loopback host, for tests. |
| `IMP_MCP_PUBLIC_PORT`          | `7071`  | The route's plain-HTTP port in the host container, on every address; publish it on the host's loopback only.                                                     |
| `IMP_MCP_SERVICE_TOKEN_FILE`   | none    | The path of the service-token file in the host container. Set it with `IMP_MCP_SERVICE_CLIENTS_FILE`, and both need `IMP_MCP_PUBLIC_URL`.                        |
| `IMP_MCP_SERVICE_CLIENTS_FILE` | none    | The path of the file that limits each service client to imps. Set it with `IMP_MCP_SERVICE_TOKEN_FILE`.                                                          |

With one service file set and not the other, impd refuses to start and names the missing variable. A
file that fails to parse stops impd at start, with the reason. For the files' format and how impd
reloads them, see [service clients](./mcp.md#service-clients).

### Telemetry

impd exports [metrics and spans](./events.md#telemetry) only when `OTEL_EXPORTER_OTLP_ENDPOINT` is
set. The OTLP exporters read the other standard `OTEL_EXPORTER_OTLP_*` variables themselves.

| Variable                      | Default | Meaning                                                                      |
| ----------------------------- | ------- | ---------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none    | The collector's base URL, such as `http://collector:4318`. Unset: no export. |
| `OTEL_EXPORTER_OTLP_HEADERS`  | none    | Headers on every export, as `key=value,key=value`, such as an API key.       |
| `OTEL_SERVICE_NAME`           | `impd`  | The `service.name` on everything impd sends.                                 |

## Host container

The host container's scripts in `host/` read these before impd starts. The network setup also reads
impd's `IMP_SUBNET`, `IMP_BROKER_PORT`, `IMP_EGRESS_DNS_PORT`, `IMP_HOST_TCP_PORTS` and
`IMP_GUEST_NETNS`, its defaults included: the entrypoint takes them from `impd --network-env`, so a
setting impd refuses stops the container before anything starts.

| Variable                     | Default                            | Read by            | Meaning                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IMP_STORAGE_BACKEND`        | `xfs`                              | `setup-storage.sh` | `zfs` mounts `IMP_ZFS_ROOT` on `/var/lib/imp` and skips the loop file.                                                                                                                                            |
| `IMP_ZFS_ROOT`               | none                               | `setup-storage.sh` | The dataset to mount; it must have `mountpoint=legacy`.                                                                                                                                                           |
| `IMP_STORAGE_LOOP`           | `1`; `0` in the release image      | `setup-storage.sh` | `1` loop-mounts `IMP_STORAGE_FILE` when nothing is mounted at `/var/lib/imp`; `0` refuses to start.                                                                                                               |
| `IMP_STORAGE_GIB`            | `200`                              | `setup-storage.sh` | The size of the sparse XFS loop file.                                                                                                                                                                             |
| `IMP_STORAGE_FILE`           | `/data/imp.xfs`                    | `setup-storage.sh` | Where the loop file lives. Unused when `/var/lib/imp` is already XFS.                                                                                                                                             |
| `IMP_UPLINK_MTU`             | none                               | `setup-net.sh`     | The MTU outside the container, for the TCP MSS clamp (less 40, or 60 for IPv6). Unset: path MTU.                                                                                                                  |
| `TAILSCALE_AUTHKEY`          | none                               | `tailscale-up.sh`  | A tagged auth key. Unset: the saved node state, if any, else no tailnet.                                                                                                                                          |
| `IMP_TAILSCALE_AUTHKEY_FILE` | none                               | `tailscale-up.sh`  | A file that holds the key instead, read by `tailscale` only to join.                                                                                                                                              |
| `IMP_TAILSCALE_HOSTNAME`     | `imp`                              | `tailscale-up.sh`  | The tailnet hostname.                                                                                                                                                                                             |
| `IMP_TAILSCALE_TAGS`         | `tag:imp`                          | `tailscale-up.sh`  | The tags the node advertises, comma-separated, or with a login server the tags its key must give it. When set, a node with other tags joins again with the key, or goes down. The e2e harness sets `tag:imp-e2e`. |
| `IMP_TAILSCALE_LOGIN_SERVER` | Tailscale's                        | `tailscale-up.sh`  | A [Headscale](./tailscale.md#headscale) control server to join, such as `http://headscale:8080`. The key carries the tags, so the node advertises none.                                                           |
| `IMP_TAILSCALE_STATE_DIR`    | `/var/lib/imp/tailscale`           | `tailscale-up.sh`  | Node state; `mem` keeps it in memory.                                                                                                                                                                             |
| `IMP_DNS`                    | `1.1.1.1,8.8.8.8`                  | `tailscale-up.sh`  | Resolvers for the container when its resolv.conf points into the tailnet.                                                                                                                                         |
| `IMP_DAEMON`                 | `/src/packages/daemon/src/main.ts` | `entrypoint`       | The impd the supervisor runs: a `.ts` file under bun, else a binary. The release image sets `/usr/local/bin/impd`.                                                                                                |
| `IMP_ENV_FILE`               | none                               | `entrypoint`       | A container `--env-file` whose lines the entrypoint exports before anything else, over the image's env. The NixOS module mounts its env file here.                                                                |

**NOTE:** impd and `tailscale-up.sh` read the same `IMP_DNS`, a comma-separated list. `dev.sh` does
not pass `IMP_DNS` from your shell, so the dev instance uses the defaults unless `.env` sets it.

**NOTE:** CPU limits need the container in a private cgroup namespace: `--cgroupns=private` on
`podman run` or `docker run`. `setup-cgroups.sh` turns them off without it
([CPU limits](./cpu-limits.md)).

## Deploy files

The release's systemd unit reads `IMP_PUBLIC_PORTS`, in the env file or the shell, and writes
`IMP_HOST_PROBED`.

| Variable           | Default               | Read by            | Meaning                                                                                                                                                        |
| ------------------ | --------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IMP_PUBLIC_PORTS` | empty                 | `imp-host.service` | Extra `podman run` words for the public listeners, such as `-p 443:7443 -p 80:7480` ([public imps](./https.md#public-imps)). NixOS publishes them its own way. |
| `IMP_HOST_PROBED`  | written at each start | `imp-host.service` | Not a setting: the unit writes the args this host supports, such as `--device /dev/zfs` and the IPv6 sysctls, to `/run/imp-host/probed.env`.                   |

## Dev instance

`scripts/dev/dev.sh` runs one host container for development. It reads these on your machine:

| Variable                  | Default                            | Meaning                                                                         |
| ------------------------- | ---------------------------------- | ------------------------------------------------------------------------------- |
| `IMP_DEV_NAME`            | `imp-dev`                          | The container name.                                                             |
| `IMP_DEV_PORT_OFFSET`     | `0`                                | Added to every published port, for parallel instances.                          |
| `IMP_DEV_DATA`            | `<repo>/.data/dev`                 | The host directory that holds the XFS file.                                     |
| `IMP_DEV_CONTAINER_CLI`   | `docker`                           | The CLI that runs the container: `docker`, or `podman` for rootful Podman.      |
| `IMP_KERNEL`              | `kernel/out/vmlinux`               | The guest kernel; a path under the repo.                                        |
| `IMP_SYSTEM_DRIVE`        | `build/imp-system.squashfs`        | The system drive; a path under the repo.                                        |
| `IMP_STORAGE_GIB`         | `200`                              | Passed to the container.                                                        |
| `IMP_DEFAULT_IMAGE`       | none                               | Passed to impd.                                                                 |
| `IMP_DEV_NETWORK`         | none                               | A Docker network for the container.                                             |
| `IMP_DEV_IP`              | none                               | The container's address on `IMP_DEV_NETWORK`.                                   |
| `IMP_DEV_PUBLISH`         | `1`                                | `0` publishes no ports: impd answers on `IMP_DEV_IP:7070` only.                 |
| `IMP_DEV_TAILNET`         | none                               | `0` keeps the container off the tailnet, whatever key there is.                 |
| `IMP_HOST_IMAGE`          | `imp-host:dev-<dir>-<hash>`        | The host image tag, one per checkout.                                           |
| `IMP_HOST_IMAGE_READY`    | none                               | `1` uses `IMP_HOST_IMAGE` as it is, without a build.                            |
| `IMP_DEV_READY_TIMEOUT_S` | `600` for `up`, `60` for `restart` | The seconds to wait for impd's `/health` to report ready.                       |
| `IMP_DEV_STOP_TIMEOUT_S`  | `30`                               | The seconds `restart` waits for the old impd to exit.                           |
| `IMP_MACHINE_ID_FILE`     | `/etc/machine-id`                  | The file that holds this machine's id, which labels the host image for `prune`. |

With `IMP_DEV_CONTAINER_CLI=podman`, `dev.sh` builds no host image, because the host image builds
with docker buildx and its cache. Load it into Podman's store with
`docker save <IMP_HOST_IMAGE> | podman load`; `dev.sh up` refuses to start without it and prints
that command. The system drive builds with Docker too, so on a host with Docker off, set
`IMP_SYSTEM_DRIVE` to a drive built before.

`dev.sh` passes `.env` in the repo root to Docker as an env file, so `IMP_DNS_API_TOKEN` and any
other secret in it is never printed. It takes `TAILSCALE_AUTHKEY` from the first of:

1. `TAILSCALE_AUTHKEY` in your environment.
2. `op read "$IMP_TAILSCALE_AUTHKEY_REF"`, only when `IMP_TAILSCALE_OP=1`, the 1Password CLI is on
   `PATH` and the read works, so other worktrees' dev instances stay off the tailnet. The reference
   defaults to `op://$IMP_OP_VAULT/imp-e2e-tailscale-oauth/client-secret`, the OAuth client of
   `tag:imp-e2e`. impz names no vault of its own: set `IMP_OP_VAULT` to the 1Password vault that
   holds the client, or set the reference. With neither, `dev.sh` skips `op` and prints a message
   that names the two variables. A client secret (`tskey-client-`) joins ephemeral and
   preauthorized, as `IMP_TAILSCALE_TAGS` or else `tag:imp-e2e`, so the instance reaches no live
   impd. The read gets 20 seconds, so a locked 1Password app cannot hang a run. A failed read stays
   quiet and falls through.
3. `TAILSCALE_AUTHKEY` in `.env`.

With none of them, the dev instance stays off the tailnet. The key reaches Docker as
`-e TAILSCALE_AUTHKEY` with no value, so it never shows in argv.

The e2e harness drops `TAILSCALE_AUTHKEY` and `IMP_TAILSCALE_LOGIN_SERVER` from the environment it
gives `dev.sh`, and passes its own key, or an empty one, over any in `.env`, because a `tag:imp` key
there reaches a live impd. When a run includes the `tailscale`, `egress` or `moves-tailnet` suite,
the harness joins the instance to a Headscale tailnet of the run's own, with a key it mints there.
When a run includes the `tailnet-names` suite with `IMP_E2E_TAILNET_NAMES=1`, the harness reads the
test tailnet's auth-keys client, from `IMP_E2E_TAILSCALE_AUTHKEY` or else
`op read "$IMP_E2E_TAILSCALE_OAUTH_REF"` (default
`op://$IMP_OP_VAULT/imp-e2e-test-tailnet-authkeys/client-secret`, with `IMP_OP_VAULT` set as for
`dev.sh`). It passes that secret to `dev.sh` as `TAILSCALE_AUTHKEY`, with
`?ephemeral=true&preauthorized=true`, `IMP_TAILSCALE_TAGS=tag:imp-e2e` and
`IMP_TAILSCALE_STATE_DIR=mem`. Every other e2e run sets `IMP_DEV_TAILNET=0`.
[The e2e tailnet](../runbooks/e2e-tailnet.md) covers both tailnets.

`dev.sh` sets `IMP_UPLINK_MTU` from this machine's default route, unless it is set.

`dev.sh` passes impd settings from your machine through an allowlist. When they are set, it passes
`IMP_IDLE_TIMEOUT_S`, `IMP_IDLE_CPU_PERCENT`, `IMP_RAM_BUDGET_MIB`, `IMP_MEMORY_SHRINK_AFTER_S`,
`IMP_MEMORY_SWAP_IN_MIB_PER_S`, `IMP_BOOT_RESERVE_PERCENT`, `IMP_BOOT_TEMPLATES`,
`IMP_WAKE_RESERVE_MIB`, `IMP_SLEEP_MIN_GUEST_UPTIME_MS`, `IMP_DEFAULT_IMAGE`, `IMP_DEFAULT_VCPUS`,
`IMP_DEFAULT_MEMORY_MIB`, `IMP_DEFAULT_DISK_GIB`, `IMP_DISK_RESERVE_GIB`,
`IMP_CHECKPOINT_MAX_COUNT`, `IMP_CHECKPOINT_MAX_BYTES`, `IMP_WATCHDOG_TIMEOUT_S`,
`IMP_WATCHDOG_ACTION`, `IMP_TAILSCALE_HOSTNAME`, `IMP_TAILNET_IDENTITIES`, `IMP_TAILNET_NAMES`,
`IMP_TAILNET_NAME_PREFIX`, `IMP_BUILD_CONTEXT_MAX_MIB`, `IMP_BUILD_MEMORY_MIB`,
`IMP_BUILD_MAX_MEMORY_MIB`, `IMP_BROKER_PORT`, `IMP_HOST_TCP_PORTS`, `IMP_KSM`,
`IMP_KSM_HEADROOM_PERCENT`, `IMP_HUGE_PAGES`, `IMP_ELASTIC_TRANSPARENT_HUGE_PAGES`,
`IMP_WARM_CAP_MIB`, `IMP_SSH_AUTHORIZED_KEYS`, `IMP_STORAGE_BACKEND`, `IMP_ZFS_ROOT`,
`IMP_ZFS_ALLOW_UIOMOVE_BUG`, `IMP_SUBNET6`, `IMP_GUEST_NETNS`, `IMP_JAILER`, `IMP_JAILER_BIN`,
`IMP_PEER_URL`, `IMP_ARTIFACT_REGISTRY`, `IMP_MOVE_TEST_CIDR`, `IMP_BUILD_TEST_REGISTRY` and
`IMP_HOST_ADDRESSES` to impd, the `IMP_BACKUP_*` variables, and the HTTPS settings except the token:
`IMP_DOMAIN`, `IMP_API_HOST`, `IMP_DNS_PROVIDER`, `IMP_DNS_API_URL`, `IMP_ACME_DIRECTORY`,
`IMP_ACME_EMAIL`, `IMP_HTTPS_PORT`, `IMP_HTTP_PORT`, `IMP_PUBLIC_IP`, `IMP_PUBLIC_HTTPS_PORT`,
`IMP_PUBLIC_HTTP_PORT`, and `IMP_ACME_CA_FILE` and `IMP_BUILD_TEST_REGISTRY_CA` as paths under the
repo. Set any other impd variable in `.env`, which `dev.sh` passes whole. A variable set only in
your shell never reaches the dev container, and impd uses its default.

`IMP_E2E=1` lets impd use the `challtestsrv` DNS provider. With `IMP_BUILD_TEST_REGISTRY` set, the
container resolves the registry's name to the address your machine resolves it to. With
`IMP_TAILNET_NAMES=1`, `dev.sh` writes the OAuth client from 1Password into the data directory and
sets `IMP_TAILNET_OAUTH_FILE`. `IMP_DEV_NETWORK` puts the container on that Docker network.
`IMP_DEV_BACKUP_ENV_FILE` names a Docker env file with the repository's `AWS_*` keys, so the keys in
your own shell never reach the container.

A ZFS dev instance needs the zfs module on the machine; `scripts/zfs-host-test.sh` runs one on a
throwaway pool.

## CLI

The CLI keeps named impd hosts in `~/.config/impz/config.json` (under `XDG_CONFIG_HOME` when set).
The file holds each host's URL and token, so the CLI writes it with mode 0600 and warns when other
users can read it. No command prints a token. The CLI kept `config.json` and `token` in
`~/.config/imp/` before its rename to `impz`. The first command that reads or writes the config
moves each of the two files that `~/.config/impz/` lacks, and never writes over a file there, so a
move that fails part way finishes on a later call. A command that uses a saved host needs only
`config.json`, so when the old `token` cannot move, the command notes the file it left behind and
goes on. A command that falls back to the token file fails on that move instead.

```sh
impz login https://imp.example.ts.net             # asks for the token; saves the host "imp"
scripts/dev/dev.sh token | impz login http://localhost:7070 --name dev
impz hosts                                         # the saved hosts; * marks the current one
impz host use dev                                  # make another host current
impz --host imp ls                                   # one call to a host other than the current
impz ls --all                                      # the imps on every saved host
impz new web --place                               # on the saved host with the most free RAM
impz host rm dev
```

`impz login` reads the token from piped stdin, or asks for it at a prompt that does not echo. It
checks the token with impd and saves the host only when impd accepts it. `--no-verify` skips the
check, and `--name` sets the host name; the default is the first label of the URL's hostname. The
CLI warns when you log in over plain http to a host that is not loopback.

The CLI takes the impd URL and its token from one source, the first of these that is set:

1. `--host <name>`: that saved host's URL and token.
2. `IMP_HOST=<name>`: the same, for a whole shell.
3. `IMP_URL`: that URL, with `IMP_TOKEN` as its token, or no token.
4. The current saved host (`impz host use`), with `IMP_TOKEN` in place of its token when set.
5. `http://localhost:7070` with `IMP_TOKEN`, or the token in `~/.config/impz/token`.

So a saved token never goes to the URL in `IMP_URL`, and `IMP_TOKEN` never goes to a host that
`--host` or `IMP_HOST` names. An empty variable counts as unset. `impz ls --all` and
`impz new --place` call every saved host, each with its own token, and ignore this list
([more than one host](./hosts.md)).

| Variable          | Default     | Meaning                                                                    |
| ----------------- | ----------- | -------------------------------------------------------------------------- |
| `IMP_HOST`        | none        | A saved host name, as `--host` takes. A URL here is an error: use IMP_URL. |
| `IMP_URL`         | none        | The impd API, without any saved host.                                      |
| `IMP_TOKEN`       | none        | The API token for `IMP_URL`, the current host or the local impd.           |
| `XDG_CONFIG_HOME` | `~/.config` | Where the CLI looks for `impz/config.json` and `impz/token`.               |

`IMP_HOST` is a CLI setting. The `IMP_HOST_IMAGE`, `IMP_HOST_ENV_FILE` and `IMP_HOST_DATA` variables
are for the deploy files and the dev instance, and have nothing to do with it.

impd writes the token to `<IMP_DATA_DIR>/token` on first start; `scripts/dev/dev.sh token` prints
it.

### Shell completions

`impz completion bash|zsh|fish` prints a completion script for commands and flags. The Homebrew
formula installs all three, once the tap is set up. By hand:

```sh
eval "$(impz completion bash)"                    # in ~/.bashrc
impz completion zsh > "${fpath[1]}/_impz"          # or eval "$(impz completion zsh)" in ~/.zshrc
impz completion fish > ~/.config/fish/completions/impz.fish
```

## Not covered here

Some `IMP_*` variables are internal to the scripts and tests: `IMP_ROOT`, `IMP_BUILD`, `IMP_DATA`,
`IMP_ID`, `IMP_CI_KERNEL`, `IMP_SMOKE_IMAGE`, `IMP_BASE_IMAGE`, and the `IMP_E2E_*` variables that
[Dev instance](#dev-instance) does not name. `IMP_HOST_IMAGE`, `IMP_HOST_ENV_FILE` and
`IMP_HOST_DATA` pick the image, the env file and the data directory for `deploy/`; the dev instance
sets its own `IMP_HOST_IMAGE` ([dev instance](#dev-instance)). `IMP_HOST_FIREWALL` (`own` or `none`)
records who owns the host's inbound firewall; `deploy/bootstrap.sh` reads it, and impd ignores it.
`IMP_HOST_IPV6` (`on` or `off`), `IMP_HOST_SUBNET6` and `IMP_HOST_NETWORK` put `imp-host` on a
Podman network with IPv6; the unit and `bootstrap.sh` read them, and impd ignores them
([IPv6](./install.md#ipv6)). `IMP_VERSION` and `IMP_RELEASE_IMAGE` name the image
`scripts/release/build-release.sh` builds. `KVER` and `KSHA256` pick the kernel source for
`kernel/build.sh` ([kernel runbook](../runbooks/kernel.md)).
