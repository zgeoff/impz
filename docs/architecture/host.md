# The host

impz runs almost entirely inside the imp-host container: impd, Firecracker, tailscaled and the
firewall for the imps' taps. The host under it is thin, and this doc is the contract it must meet,
so that any installer can meet it. Two installers exist: `deploy/bootstrap.sh` for Ubuntu and
Debian, and the NixOS module in impz's flake ([install](../guides/install.md),
[NixOS](../guides/nixos.md)). [Isolation](./isolation.md) covers what the container's boundary
holds.

## What the host gives

- **KVM** on x86_64, and cgroup v2.
- **Podman**, rootful, which runs the container.
- **Storage**, an XFS mount with reflink on the data directory or a ZFS dataset impd's backend owns,
  with the modules each needs. The container's ZFS tools must share a major version with the host's
  module ([storage](./storage/storage.md#zfs)).
- **On ZFS, a module with the zfs_uiomove fix**: 2.3.7 or later on the 2.3 line, 2.4.2 or later on
  the 2.4 line, or any later line. An older module can oops the kernel when a kill lands during a
  disk read, and the oops holds that imp's disk until a reboot
  ([minimum module versions](./storage/storage.md#zfs)). The ZFS backend refuses to start on an
  older module, and its error includes the fixed versions and the override. On a host that cannot
  upgrade, set `IMP_ZFS_ALLOW_UIOMOVE_BUG=1` to start it anyway, with a warning at start and in
  `/health`.
- **Memory settings** that turn overcommit on, keep swapping low and, on ZFS, cap the ARC. The ARC
  sits outside impd's RAM budget, so the installers set the budget from the host's RAM less a share
  for the host and the ARC cap.
- **A pool of huge pages**, reserved at boot, only on a host that turns huge pages on
  ([huge pages](./lifecycle/huge-pages.md)).
- **A firewall** that leaves the container engine's rules alone and never flushes the whole ruleset,
  since that removes the NAT the container's traffic leaves through.
- **An uplink** for the container's tailscaled. imp needs no inbound port on the host.

Each installer writes the environment file, installs the seccomp profile from the image, and
installs the unit. The unit runs the image with the arguments in one file,
`deploy/imp-host.args.json`, from which the systemd unit and the bootstrap script are generated and
which the NixOS module reads, and a test fails when they drift apart. At each start, the unit probes
the host's global addresses for the egress deny list ([egress](./network/egress.md#public)) and the
devices and sysctls the host has. The tailnet node comes back from its saved state in the data
directory when it can, and joins with a key only when it has none.

## Privileges

The container runs without `--privileged`. Its arguments drop every capability and add back the few
impd uses: the mounts for storage, cgroups and the jailer; the network for taps, routes and the
firewall; device nodes for the jail; the uid switches for the jailer; the file ownership changes for
the jailer's directories; and the bind of impd's tailnet ports below 1024. Each one was kept because
a run without it failed, and the end-to-end harness fails when a dev instance's list differs.
`/proc/sys` is read-only, so the forwarding and tap sysctls come from the container's arguments and
the scripts only check them. AppArmor is unconfined, because the engine's default profile denies
`mount`. The seccomp profile is Docker's default, which Podman reads unchanged, with one rule added,
`pivot_root`, which the jailer needs.

The container gets the userfaultfd device only when the owner turns
[huge pages](./lifecycle/huge-pages.md#the-device) on and the host kernel has the device. The device
reaches more of the kernel than a jailed process otherwise can, so no other host carries it.

Podman keeps the ports below 1024 closed to the container's processes, so the arguments add the
capability to bind them, and only the container's root gets it. Docker, which runs a dev instance,
opens those ports to every process in the container by default, and the capability changes nothing
there.

The arguments lift the cap on the container's processes that Podman sets by default, because every
imp's Firecracker and jailer processes and threads count against the container's cgroup. They also
raise the container's locked-memory limit, which bounds the pages impd locks for
[boot templates](./lifecycle/boot-templates.md#ram), since the container has no capability to lock
memory past it.

**CAUTION:** the container is not a security boundary. With the mount capability in the host's user
namespace, root in the container can mount a new procfs and write `core_pattern`, and the host's
kernel runs that program as root. Treat code that gets root in the container as root on the host.
Dropping `--privileged` stops accidents: the container sees only its devices, loads no modules, and
cannot write the host's sysctls or cgroups by mistake. A real boundary needs the container to run
without the mount capability, which the jailer's mounts need.

The container has neither the capability to write file capabilities nor the one that keeps setuid
bits across a write. impd never unpacks an image as root: it writes each image's tar into an ext4
file with `mke2fs -d`, which takes owners, modes and file capabilities from the tar's headers, so an
image with `ping` or a privileged server needs no privilege to add. impd sets the `user.*`
attributes itself afterwards, from the same headers. The host image carries libarchive, which
`mke2fs -d` needs to read a tar, and impd refuses to start when `mke2fs -d` cannot read one.

## The Docker socket

imp-host gets no Docker or Podman socket and ships no client for either. impd fetches the builder
image that every build and pull runs in from its registry
([images](./storage/images.md#where-builds-run)), so no process in the container calls the host's
engine, which only starts and stops imp-host. The missing socket closes only one path out of the
container: the mount capability above is still a way out.

## The host firewall

The host needs no inbound port for imp. impd's ports are published on the host's loopback only, the
tailnet reaches impd inside the container, and impd's own tables live in the container's namespace,
where the host's firewall never sees them. The owner chooses who owns the host's inbound firewall:
impz's own table, an input chain that drops all but SSH, ICMP and DHCP, or the platform's firewall,
such as NixOS's. In nftables a drop in any base chain wins, so impz's table blocks whatever another
firewall allows, and the NixOS module refuses it beside the platform's. If your firewall filters
forwarding, admit the container's bridge, or the imps' traffic never leaves.
