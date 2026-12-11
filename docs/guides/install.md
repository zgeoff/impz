# Install

impz runs on one Linux machine, in one host container, as the release image or as the dev instance:

- **The release image** for a server: impd, the `impz` CLI, the guest kernel and the system drive
  are baked in, and nothing from the repo is mounted. To set up a fresh server with one command,
  follow [bootstrap a server](#bootstrap-a-server); to do the steps by hand, follow
  [run the release image](#run-the-release-image).
- **The dev instance** for working on impz: `scripts/dev/dev.sh` builds the host container and runs
  impd from the repo. To run it, follow the [set up](#set-up) steps below.

## Needs

- `/dev/kvm`: bare metal, or a VM with nested virtualization (WSL2 works).
- A container engine: rootful Podman for the release image, and Docker for the dev instance, whose
  host image builds with Docker. `dev.sh` runs the dev instance under Docker by default, or under
  Podman with `IMP_DEV_CONTAINER_CLI=podman` ([dev instance](configuration.md#dev-instance)). The
  host container runs as root with the capabilities in
  [privileges](../architecture/host.md#privileges). It gets no Docker socket
  ([the Docker socket](../architecture/host.md#the-docker-socket)). That closes the Docker socket
  path only: `SYS_ADMIN` still lets root out of the container.
- A host kernel with the iptables `rpfilter` and `addrtype` matches (`xt_rpfilter`, `xt_addrtype`).
  The host container loads its rules into its own network namespace, and the guard against spoofed
  guest addresses and the broker's port rule need both. Most distribution kernels and WSL2 have
  them; `setup-net.sh` fails at start without them.
- A Tailscale tailnet and a tagged auth key for it. Other machines reach impd and the imps through
  the tailnet, and without one impd listens on the host's loopback only. A public imp still listens
  on every address ([public imps](./https.md#public-imps)). For the key and the ACL, follow the
  [Tailscale guide](./tailscale.md).
- [Bun](https://bun.sh) for the CLI, and Go for the guest agent.
- Disk for the sparse XFS file. `IMP_STORAGE_GIB` (default 200) sets its apparent size; the file
  takes only the space imps write.

## Set up

1. Clone the repo and install the dependencies:

   ```sh
   git clone https://github.com/zgeoff/impz && cd impz
   bun install
   ```

2. Build the guest kernel. The first build takes about 9 minutes; for the details, see the
   [kernel runbook](../runbooks/kernel.md).

   ```sh
   kernel/build.sh
   ```

3. To put imps on your tailnet, write a tagged auth key to `.env` in the repo root. For the key and
   the ACL, follow the [Tailscale guide](./tailscale.md).

   ```sh
   TAILSCALE_AUTHKEY=tskey-auth-…
   ```

4. Start impd. `up` builds the host image, rebuilds the system drive from `agent/`, starts the
   container, and waits until impd reports ready.

   ```sh
   scripts/dev/dev.sh up
   ```

5. Give the CLI the token:

   ```sh
   scripts/dev/dev.sh token | scripts/impz login http://localhost:7070 --name dev
   ```

   Or `export IMP_TOKEN=$(scripts/dev/dev.sh token)` in each shell.

6. Check it:

   ```sh
   impz info
   impz new box && impz exec box -- uname -a
   ```

**NOTE:** The guides write `impz` for the CLI. From the repo, `scripts/impz` runs it; link it onto
your `PATH` as `impz`, or use `scripts/impz` in its place.

For every variable, see [configuration](./configuration.md); for restarts and day-to-day care, see
[operations](./operations.md).

## What `dev.sh up` does

- Builds the `dev` target of `host/Dockerfile` as the host image, tagged for this checkout
  ([worktrees](../runbooks/development.md#worktrees)), and rebuilds `build/imp-system.squashfs` (the
  agent's system drive) from `agent/`, so a changed agent reaches the next imp. The Docker cache
  makes the rebuild take about half a second when the agent is unchanged. With `IMP_SYSTEM_DRIVE`
  set, it uses that drive as it is.
- Starts the container with the deploy's privileges (`deploy/imp-host.args.json`, with this
  checkout's seccomp profile), the loop devices, and the repo mounted at `/src` and at its own path.
- Keeps data in `.data/dev/imp.xfs`, a sparse XFS file that the container loop-mounts on
  `/var/lib/imp`.
- Publishes the API on 7070, the proxy on 7080, and per-imp ports 20000–20063.

## WSL2 notes

- The WSL 6.6 kernel rejects newer `mkfs.xfs` defaults. `setup-storage.sh` passes
  `-i nrext64=0,exchange=0 -n parent=0`.
- WSL's uplink MTU is 1360. `dev.sh` passes it to the container, which clamps guest TCP MSS to
  match.
- If the host runs Tailscale with MagicDNS, the container uses public resolvers instead, because its
  own tailscaled would capture `100.100.100.100`.

## Bootstrap a server

[`deploy/bootstrap.sh`](../../deploy/bootstrap.sh) takes a fresh Ubuntu 24.04 or 26.04, or Debian
13, server, x86_64 with KVM, to a running impd. It needs no other file from the repo, so copy it to
the server and run it as root. Take it from a release tag: it runs the image of its own release
([run the release image](#get-it)).

<!-- x-release-please-start-version -->

```sh
curl -fsSLO https://raw.githubusercontent.com/zgeoff/impz/v9.0.0-rc/deploy/bootstrap.sh
install -m 0600 /dev/null /root/ts-key && vi /root/ts-key        # the auth key, one line
bash bootstrap.sh --dry-run --data-device /dev/nvme1n1 --tailscale-authkey-file /root/ts-key
bash bootstrap.sh --yes --data-device /dev/nvme1n1 --tailscale-authkey-file /root/ts-key
```

<!-- x-release-please-end -->

Log in as root to run it. The firewall phase reads `SSH_CONNECTION` to keep your session's port
open, and plain `sudo` drops it, so the script refuses a run under `sudo` without it. If you must
use `sudo`, check first that `sudo --preserve-env=SSH_CONNECTION env | grep SSH_CONNECTION` prints
the variable, then run the script that way. `sudo -E` is not enough on Ubuntu 26.04, whose `sudo-rs`
ignores `-E`. `--dry-run` prints every change and makes none. `--check` does the same and exits 2
when a change is pending, 1 on an error or a refusal, and 0 when nothing is pending. A run changes
only what differs from the state it sets up, so a second run changes nothing.

**CAUTION:** `--data-device` formats the device. The script refuses a device that is mounted, has
partitions, is a RAID or LVM member, holds the root filesystem, or has any signature but XFS (or,
with ZFS, the pool's own). Check the device name with `lsblk` before the run all the same.

The phases run in order:

- **preflight:** Checks root, the OS, x86_64, `/dev/kvm` and `vmx`/`svm`, before any change. It
  refuses a host whose imp-host runs under Docker, which `deploy/upgrade.sh` moves to Podman
  ([upgrade](./operations.md#upgrade)). It refuses an env file whose last `IMP_HOST_IMAGE=` is
  empty, which would give the units no image, unless `--image` sets it.
- **packages:** Installs `xfsprogs`, `nftables`, `jq` and Podman from the distribution, with
  `catatonit`, `netavark` and `aardvark-dns`. A Docker that is already installed stays, and imp
  never uses it. With ZFS, also `zfsutils-linux`; on Debian, `zfs-dkms` and the kernel headers from
  `contrib`, which the script adds.
- **storage:** Makes `--data-device` XFS with reflink (fstab by UUID), or creates the `--loop-file`
  on the root filesystem (fstab `loop`). Mounts it on `/var/lib/imp` with `nosuid`. With
  `/var/lib/imp` already mounted, it only checks it is XFS with reflink, and warns when it lacks
  `nosuid`. An fstab entry an older bootstrap wrote, without `nosuid`, is kept with the same
  warning. With ZFS, see [ZFS](#zfs).
- **kernel:** Writes `vm.overcommit_memory = 1` and `vm.swappiness = 1` to
  `/etc/sysctl.d/90-imp.conf`, and `kvm`, `tun` and `loop` to `/etc/modules-load.d/imp.conf`, and
  applies both. Swap stays as the installer made it. With ZFS, also `zfs`, and the ARC cap in
  `/etc/modprobe.d/imp-zfs.conf`.
- **ksm:** Only with `--ksm` or `--no-ksm`. `--ksm` writes `/etc/tmpfiles.d/imp-ksm.conf`, which
  starts ksmd with zero-page merging at boot, applies it, and sets `IMP_KSM=1` in the env file. It
  refuses in a container and on a kernel older than 6.10. `--no-ksm` removes the rule, writes 2 to
  `/sys/kernel/mm/ksm/run`, which stops ksmd and unmerges every merged page, and sets `IMP_KSM=0`. A
  running imp keeps its merge flag until it restarts, and impd logs each such VM it adopts. KSM is
  off by default; read the caution in [KSM](../architecture/lifecycle/ram-governor.md#ksm) first.
- **firewall:** Disables `ufw` and `firewalld`, and loads `/etc/imp/firewall.nft` with
  `imp-firewall.service`, after `nft -c` accepts the ruleset. It refuses while `nftables.service` is
  enabled. With `--host-firewall none`, it does none of this ([Firewall](#firewall)).
- **ipv6:** With IPv6 on, keeps the host's router adverts, then creates the `imp-host` Podman
  network ([IPv6](#ipv6)). With `--ipv6 off`, removes what an earlier run made.
- **imp:** Writes `/etc/imp/imp-host.env` (0600), `/etc/systemd/system/imp-host.service`, pulls the
  image of the script's release, or the `--image` it pins in the env file (or loads
  `--image-archive`), and refuses an image whose `imp.host-contract` label is not `no-docker`, then
  starts imp-host. It removes the `imp-docker-proxy` unit an older release installed. The unit has
  `RequiresMountsFor=/var/lib/imp`, so it never starts before the XFS mount. With ZFS, a drop-in
  orders it after `zfs.target`.
- **tailscale:** With a key in the env file, waits for the node to be `Running`, then blanks the key
  ([the Tailscale key](#the-tailscale-key)).
- **health:** Waits for `impz info`, and checks that `imp-host` publishes ports on `127.0.0.1`,
  apart from the ports in `IMP_PUBLIC_PORTS` ([Firewall](#firewall)), and that a joined tailnet node
  is `Running`. With IPv6 on, it checks that the container has an IPv6 default route and that impd
  logged IPv6 on. Then it creates an imp from `ubuntu` with 512 MiB, runs `uname -a` in it, and
  destroys it. `--skip-health` skips the phase.

### Disk layout

Give impz a disk or a partition of its own. Put the OS on the rest:

| Mount          | Size                              | Notes                                                            |
| -------------- | --------------------------------- | ---------------------------------------------------------------- |
| `/`            | 50–100 GiB                        | The OS, Podman's images and the env file.                        |
| swap           | what the installer makes, ≤ 8 GiB | `vm.swappiness = 1` keeps guest memory in RAM.                   |
| `/var/lib/imp` | the rest                          | XFS with reflink: imp disks, snapshots, memory files and images. |

OVH Rise and Vultr bare metal ship two NVMe disks, and their installers can put the OS on a RAID 1
of both. Either keep the second disk out of the RAID and give it as `--data-device`, or make a RAID
array or partition for impz in the installer and give that (`--data-device /dev/md2`). The script
does not partition disks. OVH's default template gives the free space to `/home`; the script refuses
that partition while it is mounted, so pick a layout without it in the installer.

On a host with no spare disk, such as a VPS with one virtual disk and no block volumes, pass
`--loop-file /srv/imp.xfs`: a sparse XFS file on the root filesystem, loop-mounted on
`/var/lib/imp`. By default it gets the free space on `/` less the larger of 30 GiB and 15 %, which
the OS, Podman's images and logs keep; `--loop-size GIB` sets the size instead. The script refuses a
file below 20 GiB. It puts a loop device in the I/O path, so prefer a disk or partition when there
is one. ZFS needs a device; the script makes no pool on a file.

### ZFS

`--storage zfs` puts impz on a ZFS pool instead ([storage](../architecture/storage/storage.md#zfs)):

```sh
bash bootstrap.sh --yes --storage zfs --data-device /dev/nvme1n1   # pool tank, dataset tank/imp
bash bootstrap.sh --yes --storage zfs --zfs-pool fast              # an existing pool: fast/imp
```

- With `--data-device`, the script creates the pool on it with the properties in
  [`deploy/zfs-pool.json`](../../deploy/zfs-pool.json), or imports it when the device already holds
  that pool. Without it, the pool must be imported already; make a mirror that way, with the same
  properties.
- It creates `<pool>/imp` with `mountpoint=legacy` and sets `IMP_STORAGE_BACKEND=zfs` and
  `IMP_ZFS_ROOT=<pool>/imp` in the env file. The host never mounts the dataset; the container mounts
  it on `/var/lib/imp`, and impd creates the children.
- A later run without `--storage` keeps the env file's backend. The script refuses to switch
  backends, since the imps would stay behind on the old one.
- ZFS takes no `--loop-file`.
- The host image ships the 2.4 tools, which share a major version with every 2.x module. Debian 13's
  module (2.3.9) has the zfs_uiomove fix. The stock modules of Ubuntu 24.04 (2.2.2) and Ubuntu 26.04
  (2.4.1) are older than the fix, so impd refuses to start on them. Install a module with the fix
  (2.3.7 or later on the 2.3 line, 2.4.2 or later on the 2.4 line), or set
  `IMP_ZFS_ALLOW_UIOMOVE_BUG=1` in the env file to start anyway
  ([the host](../architecture/host.md#what-the-host-gives)).

### RAM budget

The script sets `IMP_RAM_BUDGET_MIB` to the RAM the kernel reports, less the larger of 8 GiB and 15
%. The host keeps that for itself, Podman, impd and the page cache. With ZFS, the script caps the
ARC at 10 % of RAM, within 1 to 8 GiB, and takes that out of the budget too: uncapped, the ARC grows
to half of RAM. On a 64 GB box:

| What                                    | XFS MiB | ZFS MiB |
| --------------------------------------- | ------- | ------- |
| MemTotal (64 GB reports about 62.5 GiB) | 64,000  | 64,000  |
| Kept for the host: max(8192, 15 %)      | 9,600   | 9,600   |
| ZFS ARC cap (`zfs_arc_max`)             | none    | 6,400   |
| `IMP_RAM_BUDGET_MIB`                    | 54,400  | 48,000  |

On XFS that is about 170 awake imps at the 317 MiB that the end-to-end scale test measured for an
imp filling 256 MiB, or 26 at 2 GiB each fully used. Sleeping imps cost only disk.

The script writes the budget when the env file holds the template's `16384` or nothing. Any other
value is yours and stays. On a host too small for the formula, where the budget comes out below 512
MiB, the script refuses the run, prints the RAM and the formula, and asks you to set
`IMP_RAM_BUDGET_MIB` in `/etc/imp/imp-host.env` yourself.

### The Tailscale key

The key goes to `/etc/imp/imp-host.env` only, and is never printed. The host container is the
tailnet node; the host OS stays off the tailnet, and you reach it over public SSH.

Use a tagged, non-ephemeral, single-use key ([Tailscale guide](./tailscale.md)). Once the node is
`Running`, the script blanks the key in the env file: the node state in `/var/lib/imp/tailscale`
keeps it joined, and `tailscale-up.sh` starts `tailscaled` from that state when there is no key. A
later run with `--tailscale-authkey-file` sees the saved state and does not write the key again. For
an older image that still needs the key at every start, the script keeps the key and warns. After
the blank, the script restarts `imp-host`, so the key leaves the container's environment too.

Delete the `--tailscale-authkey-file` source after the run (the script reminds you); it is the only
copy left. To join again (after the node was removed from the tailnet, say), delete
`/var/lib/imp/tailscale` and run the script with a new key.

**CAUTION:** An image older than the key-less start (`imp.tailscale-keyless` label) skips
`tailscaled` when the key is blank. A rollback to such an image takes the node off the tailnet at
its next start. Put a new key in `/etc/imp/imp-host.env` before you roll back that far.

### Firewall

The `inet imp_host` table filters input only, for IPv4 and IPv6 alike: loopback, established
connections, ICMP and ICMPv6 (neighbour discovery and router adverts), the DHCP and DHCPv6 clients,
and SSH. Every other port is closed on both. `imp-host` publishes its ports on `127.0.0.1`, apart
from the ports in `IMP_PUBLIC_PORTS`. The health phase fails when `imp-host` publishes any other
port past loopback; it reads `IMP_PUBLIC_PORTS` from the env file. Podman's netavark keeps the
forwarding rules, and a reload replaces this table alone. The SSH ports are those `sshd -T`,
`ssh.socket` and the live `sshd` listeners report, plus `--ssh-port`. The script refuses the run
when the current SSH session's port is not among them, and warns when `sshd` allows password logins.

On a host whose platform owns the firewall, run with `--host-firewall none`. The script then adds no
host rules and leaves `ufw` and `firewalld` alone, and the env file records
`IMP_HOST_FIREWALL=none`, so later runs keep it. On a host that an earlier run gave the `imp_host`
table, the flag removes the table and `imp-firewall.service`. Without the flag, a table that is
still there beside `IMP_HOST_FIREWALL=none` is drift: `--check` exits 2, and `--yes` refuses. impz
needs no inbound port either way ([host contract](../architecture/host.md#the-host-firewall)).

### IPv6

Imps get IPv6 only when the `imp-host` container has an IPv6 default route
([IPv6](../architecture/network/networking.md#ipv6)). Podman's default bridge is IPv4 only, so with
IPv6 on, `imp-host` runs on its own Podman network instead:

```sh
podman network create --ipv6 --subnet <IMP_HOST_SUBNET6> --disable-dns --interface-name br-imphost imp-host
```

netavark's NAT66 gives the container an IPv6 default route, and impd's `IMP_SUBNET6=auto` puts the
imps behind its own NAT66 on top. The bridge has a fixed name, `br-imphost`, so a host firewall can
admit it; on NixOS the module does ([IPv6 on NixOS](./nixos.md#ipv6)). The network has no DNS server
of its own, and Podman gives the container the host's resolvers: a server on the bridge would listen
in the host's namespace, where the host firewall drops its queries.

- **`--ipv6 auto|on|off`:** `auto`, the first run's default, is on when the host's IPv6 default
  route leaves through an interface with a global address. The env file records `IMP_HOST_IPV6=on`
  or `off`, and later runs keep it, so a host whose route is down for a moment does not lose imps'
  IPv6. `IMP_HOST_SUBNET6` is a random unique local /64, made once; `IMP_HOST_NETWORK` is
  `--network imp-host`, the words the unit passes to `podman run`.
- **A host bootstrapped before IPv6:** its env file has no `IMP_HOST_IPV6`, so a re-run resolves
  `auto`. When that comes out on, the run creates the network and restarts `imp-host` on it. When
  the host's router adverts need a client's config first (below), `auto` warns and stays off.
- **A network that differs:** another subnet, no IPv6, or another bridge name. `--check` reports it,
  and a run stops `imp-host` and creates the network again, when nothing else is on it. The unit
  only creates the network when it is missing, so after a manual change run the script.
- **Off again:** `--ipv6 off` stops `imp-host`, removes the network and the router advert file
  below, and `imp-host` comes back on the default bridge. Every imp that has an IPv6 prefix boots
  cold at its next start ([a new prefix](../architecture/network/networking.md#ipv6)). An env file
  set to off beside the network is drift: `--check` exits 2, and `--yes` refuses.

**CAUTION:** netavark turns on `net.ipv6.conf.all.forwarding` for an IPv6 network. With forwarding
on, the kernel ignores router adverts on an interface with `accept_ra=1`. A host whose IPv6 default
route comes from router adverts then loses the route when it expires, about half an hour later, and
the host's IPv6 with it. The ipv6 phase settles this before it creates the network:

- **The kernel takes the adverts** (`accept_ra` is 1): the script writes
  `/etc/sysctl.d/90-imp-ipv6.conf` with `net/ipv6/conf/<uplink>/accept_ra = 2`, which keeps them
  with forwarding on, and applies it. The slash form keeps a dotted name such as `eth0.100` whole.
  The file stays when you roll the host back or remove impz; `--ipv6 off` removes it, and the live
  value stays until a reboot.
- **A client takes them** (`accept_ra` is 0): systemd-networkd (and netplan, which uses it),
  NetworkManager or dhcpcd. networkd keeps them with forwarding on when the uplink's `.network` file
  sets `IPv6AcceptRA=yes` (netplan: `accept-ra: true`), and the script reads that. For any other
  client, `--ipv6 on` stops, says which client it found, and asks you to check its config, and
  `auto` warns and stays off. Run again with `--ipv6 on --ra-handled` once the client keeps router
  adverts with forwarding on, and check `ip -6 route show default` half an hour later. A later run
  with the network in place only logs the client.
- **A static route,** or no IPv6 default route: nothing to do.

**CAUTION:** With `--host-firewall none`, the platform's input filter alone decides what imp traffic
on `br-imphost` (or `podman0`) reaches on the host itself. Make sure it drops input from those
bridges to host services that imps must not reach, such as a k3s API or a database on a host
address.

The script does not set up a routed /64 in place of NAT66. To use one, set `IMP_SUBNET6=<prefix>`
and route the prefix to the container's address on `imp-host`
([IPv6](../architecture/network/networking.md#ipv6)).

### Test it

`scripts/test-bootstrap.sh` runs the script in a privileged container with systemd as PID 1, on
Debian 13 and Ubuntu 24.04 and 26.04, with a loop file and Podman inside. It checks `--check` on the
fresh host, a first run, `--check` and a second run with no change. It fails when the host's `vm.*`
and `kernel.*` sysctls or loaded modules change. In a container, the script writes the kernel
settings and does not apply them, except `accept_ra`, which is per network namespace. Each distro
runs with `--ipv6 on`, as CI has no IPv6 route out.

On Debian, the test also checks a network with another subnet, `accept_ra=2` on a dotted interface
with a fake router-advert route, `--ipv6 off`, the refusal when a client takes the adverts, the
`--data-device` refusals and what `--check --storage zfs` plans. With `--stub`, it then installs
Docker, runs imp-host under Docker with the unit's arguments, and checks that `deploy/upgrade.sh`
moves the host to Podman and that the moved container reads a file the Docker one wrote to
`/var/lib/imp`. With `--health`, an imp also reaches an IPv6 address outside the container. `--zfs`
adds a real ZFS run on Ubuntu 24.04, on a pool with a unique name that the test destroys; it needs
the zfs module loaded on the host, which WSL2 does not have.

```sh
scripts/test-bootstrap.sh --stub --zfs                        # a stand-in image (what CI runs)
scripts/test-bootstrap.sh --image imp-host:<tag> --health     # a release image; boots an imp
```

Nothing has run on a real OVH or Vultr server yet.

## The CLI on another machine

The `impz` CLI is one binary with no runtime to install, for Linux and macOS on arm64 and x64. Each
release attaches it to the GitHub release.

```sh
curl -fsSL https://raw.githubusercontent.com/zgeoff/impz/main/install.sh | sh  # into ~/.local/bin
brew install zgeoff/tap/impz                                                 # with completions
```

`install.sh` checks the binary against the release's `SHA256SUMS` before it installs it, and checks
its provenance attestation too when the `gh` CLI is on `PATH` and logged in. It fails when the
newest release has no `SHA256SUMS` yet. `IMP_INSTALL_VERSION` pins a release, `IMP_INSTALL_DIR`
picks the directory and `IMP_RELEASES_URL` picks the releases page. A release from before the CLI's
rename to `impz` installs as `imp`, the name it had then.

The tap's `impz` formula (`Formula/impz.rb`) replaces the `imp` formula (`Formula/imp.rb`), which is
deprecated. The tap no longer offers `imp`, so an `imp` installed from the tap gets no new release.
Switch such a machine to `impz`:

```sh
brew uninstall imp
brew install zgeoff/tap/impz
```

macOS quarantines a binary downloaded with a browser, and Gatekeeper then refuses to run it. Clear
the flag once (Homebrew and `install.sh` use curl, which sets no quarantine flag):

```sh
xattr -d com.apple.quarantine ./impz-darwin-arm64
```

Then point it at an impd and its token (impd writes the token to `<IMP_DATA_DIR>/token`):

```sh
impz login https://imp.example.ts.net
impz ls
```

For saved hosts, `--host` and shell completions, see [configuration](./configuration.md#cli).

## Run the release image

The release image runs the compiled impd from `/usr/local/bin/impd` with the kernel and the system
drive from `/usr/local/share/imp`. `impz info` shows the kernel version and the sha256 of both.

### Get it

Each release pushes the image to `ghcr.io/zgeoff/imp-host`, tagged with its version and `latest`,
for linux/amd64 only. The GitHub release has the CLI for Linux and macOS (`impz-linux-x64`,
`impz-linux-arm64`, `impz-darwin-x64`, `impz-darwin-arm64`), the guest kernel `vmlinux` and the
system drive `imp-system.squashfs`, both x86_64 and the same bytes as in the image, the arm64 guest
kernel `Image-arm64` and system drive `imp-system-arm64.squashfs`, and `SHA256SUMS` over all of
them. Check an asset or the image against them:

```sh
sha256sum -c SHA256SUMS
gh attestation verify impz-linux-x64 -R zgeoff/impz \
  --signer-workflow zgeoff/tools/.github/workflows/release-assets.yml
gh attestation verify oci://ghcr.io/zgeoff/imp-host:<version> -R zgeoff/impz
```

<!-- x-release-please-start-version -->

```sh
podman pull ghcr.io/zgeoff/imp-host:9.0.0-rc
gh release download -R zgeoff/impz -p 'impz-linux-x64' -p SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS && install -m 0755 impz-linux-x64 ~/.local/bin/impz
```

<!-- x-release-please-end -->

The deploy files run the image of their own release. `deploy/bootstrap.sh` and the unit name
`ghcr.io/zgeoff/imp-host:X.Y.Z`, where X.Y.Z is the version in impz's `package.json`, and
`deploy/upgrade.sh` moves the host to the release it comes from
([upgrade](./operations.md#upgrade)). On `main`, `package.json` holds the last release until the
next one, so the files there can name an image older than their own code. Files from a release tag
name that release's image, which is why [bootstrap a server](#bootstrap-a-server) fetches
`bootstrap.sh` from one. A release tag's image appears on ghcr.io when the main run of the tagged
commit passes and its release jobs tag it, about an hour after the merge.

To run another image, set `IMP_HOST_IMAGE`: in `/etc/imp/imp-host.env`, or with
`bootstrap.sh --image`. Each release also moves the `latest` tag; to run `latest`, choose it on
purpose with `IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host`.

### Build it

```sh
scripts/release/build-release.sh          # tags imp-host:<git describe>; IMP_VERSION overrides the version
```

The build is multi-stage: the guest kernel, the agent and its system drive, impd and the CLI each
build in their own stage. The kernel stage runs `kernel/build.sh` and reads only it,
`kernel/version`, `kernel/config-base`, `kernel/docker.fragment` and `kernel/make-vmlinux.sh`, so a
change anywhere else reuses the cached kernel layer. A CI runner without that cache rebuilds the
kernel; pass `--cache-from` and `--cache-to` through `build-release.sh` to keep it.

The kernel toolchain and `mksquashfs` come from dated Ubuntu and Debian snapshots, and the build
stamps and drive times are fixed, so the same sources give the same `vmlinux` and
`imp-system.squashfs` bytes. `kernel/build.sh` and `scripts/release/build-system-drive.sh` use the
same stages, so the dev instance boots the same bytes as the release image. A release that leaves
them alone does not change which drive or kernel the imps boot, and impd keeps an older drive while
a snapshot needs it ([upgrades](./operations.md#upgrade)). Only these two files are reproducible;
the image digest is not (apt packages, timestamps and the compiled impd differ per build).

`scripts/release/check-reproducible.sh` checks that the two files are reproducible: one cold build,
one on a fresh builder, and one after a change under `packages/`. It takes 5 to 20 minutes; to run
it in CI, start the `Reproducible` workflow by hand.

### Prepare the host

1. Put `/var/lib/imp` on an XFS filesystem with reflink, a partition of its own:

   ```sh
   mkfs.xfs -m reflink=1 /dev/<partition>
   echo '/dev/<partition> /var/lib/imp xfs defaults,nosuid 0 2' >> /etc/fstab
   mkdir -p /var/lib/imp && mount /var/lib/imp
   ```

   The release image refuses to start when `/var/lib/imp` is not an XFS mount with reflink. It never
   falls back to a loop file inside the container, which would go away with the container and take
   every imp with it. For ZFS in place of XFS, set `IMP_STORAGE_BACKEND=zfs` and `IMP_ZFS_ROOT`
   ([ZFS](#zfs)).

2. Write the settings, from [`deploy/imp-host.env.example`](../../deploy/imp-host.env.example):

   ```sh
   install -d /etc/imp
   install -m 0600 deploy/imp-host.env.example /etc/imp/imp-host.env   # then edit it
   ```

   Without `TAILSCALE_AUTHKEY` the host is local-only: the API and the proxy listen on
   `127.0.0.1:7070` and `127.0.0.1:7080`, and no imp but a [public](./https.md#public-imps) one is
   reachable from another machine. With a key, the tailnet reaches impd and every imp through the
   container's own `tailscaled`. Use a non-ephemeral tagged key on a server
   ([Tailscale guide](./tailscale.md)).

### Start it

[`deploy/imp-host.service`](../../deploy/imp-host.service) runs the container with `podman run` in
the foreground, so systemd supervises it. It runs with the privileges of
[`deploy/imp-host.args.json`](../../deploy/imp-host.args.json)
([privileges](../architecture/host.md#privileges)) in a private cgroup namespace (for
[CPU limits](./cpu-limits.md)) with `/var/lib/imp` mounted, and gives impd 120 seconds to sleep
every imp on stop. It needs the seccomp profile at `/etc/imp/imp-host.seccomp.json`:

```sh
install -D -m 0644 deploy/imp-host.seccomp.json /etc/imp/imp-host.seccomp.json
install -m 0644 deploy/imp-host.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now imp-host
```

Then, on the host:

```sh
podman exec imp-host impz info     # the CLI is in the image and finds the token itself
```

### Images on a server

`impz image build <directory>` uploads the directory from the machine that runs the CLI, so a
checkout on your laptop is enough ([images](./images.md#build-an-image)):

```sh
impz image build images/base --name base
```

An image from a public registry goes in with `impz image add <ref>`, which pulls it in a builder imp
([add an image](./images.md#add-an-image)).

Until an image named `IMP_DEFAULT_IMAGE` (default `base`) exists, `impz new` uses `ubuntu` and impd
logs a warning at start.

On a new host, impd's first start fetches its builder image (`IMP_BUILD_IMAGE`, the published
`imp-base`, about 700 MB unpacked) from its registry and adds it as `imp-builder`. It then adds
`ubuntu` in a builder imp. If impd can't fetch the builder image, every add and build fails with an
error that names `IMP_BUILD_IMAGE`. A fetch that hangs fails after 10 minutes, and the next add or
build fetches again. A client that disconnects stops waiting, and the fetch goes on for the others.
