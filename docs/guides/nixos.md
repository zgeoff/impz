# Run impz on NixOS

Add the impz module to your x86-64 NixOS flake and point it at your storage. Keep your credentials
outside the Nix store and configure their paths in the module. After rebuilding, boot a test imp to
check that the host works. When you reinstall NixOS, keep the pool and reuse the same host ID and
dataset.

## Install and check the host

1. Make sure the host has KVM. For ZFS, use a kernel that supports it and create or import the pool
   before starting impz. On a reinstall, reuse the pool's existing `networking.hostId`. Leave
   `services.imp.zfs.importPool` enabled unless another part of your configuration imports the pool
   at boot. If you reuse an existing dataset, check that it has `mountpoint=legacy` and leave it for
   the container to mount.

   With the default import settings, NixOS imports the pool at boot. The module creates the dataset
   if it is missing. If an import reports a missing pool after you override `boot.zfs.devNodes`,
   check for links to your disks in the directory you chose. The module defaults to
   `/dev/disk/by-partuuid`.

   For XFS, prepare a filesystem with reflink and skip the pool and dataset instructions.

2. Merge this example into your existing `flake.nix`. Keep your nixpkgs pin, system configuration
   and host ID. Replace `vX.Y.Z` with a published impz release tag, and `tank` and `tank/imp` with
   your pool and dataset.

   ```nix
   {
     inputs = {
       nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
       imp.url = "github:zgeoff/impz/vX.Y.Z";
       imp.inputs.nixpkgs.follows = "nixpkgs";
     };

     outputs = { nixpkgs, imp, ... }: {
       nixosConfigurations.server = nixpkgs.lib.nixosSystem {
         system = "x86_64-linux";
         modules = [
           ./configuration.nix
           imp.nixosModules.imp
           {
             networking.hostId = "a31c8d72";
             services.imp = {
               enable = true;
               zfs.pool = "tank";
               zfs.root = "tank/imp";
             };
           }
         ];
       };
     };
   }
   ```

   By default, you get the host image that matches the release tag. To upgrade, change the tag and
   rebuild. If you use an unreleased commit, set `services.imp.image` to an image built from that
   commit. To load from a local archive, set `services.imp.imageArchive` and make
   `services.imp.image` match the tag saved in the archive. See the
   [host container contract](../architecture/isolation.md#host-container).

   If you use XFS, set `services.imp.storage = "xfs"` and declare `fileSystems."/var/lib/imp"` as an
   XFS mount with reflink and the `nosuid` mount option. Omit the `services.imp.zfs` settings.

3. For a local smoke test, go straight to the rebuild. To set up remote access or backups now, add
   the [secret file paths](#the-env-file) and [network settings](#what-it-sets) before you rebuild.
   Apply all of your settings in the same rebuild.

4. Run the rebuild from your flake directory. Replace `server` with your configuration name.

   ```sh
   sudo nixos-rebuild switch --flake .#server
   sudo systemctl status imp-host
   ```

   Expect `imp-host` to be active. If `imp-host` fails to start, check the unit that prepares the
   image. If you use ZFS, check the unit that prepares the dataset too.

   ```sh
   sudo journalctl -b -u imp-host -u imp-host-image -u imp-zfs-dataset
   ```

   If you tune the ZFS cache, set `services.imp.zfs.arcMaxMiB` so the module uses the same cap for
   ZFS and for the RAM budget. Remove any separate `zfs_arc_max` setting. If the calculated RAM
   budget prevents startup, set `services.imp.ramBudgetMiB` to a budget that leaves room for NixOS,
   Podman and the ZFS cache.

5. Run `impz info` until the daemon reports the storage backend and version. Then create a test imp
   with an unused name and run a command in it.

   ```sh
   sudo podman exec imp-host impz info
   sudo podman exec imp-host impz new nixos-smoke --image ubuntu
   sudo podman exec imp-host impz exec nixos-smoke -- uname -a
   ```

   Expect Linux kernel information from inside the imp. If `ubuntu` is missing, check the host
   journal for a default image import failure. When you finish, delete the test imp and its disk
   with `sudo podman exec imp-host impz rm nixos-smoke`. For access from another machine, see
   [connect to the host](./client.md#connect-to-the-host).

## The env file

Keep secret values outside the flake and the Nix store. Put only non-secret values in
`services.imp.settings` because Nix writes those values to the store. Use absolute strings for the
paths to secret files.

1. Put the files you need in a directory owned by `root` with mode `0700`, such as
   `/var/lib/imp-host/secrets`. Set each file's owner to `root` and its mode to `0400`. If you use a
   secrets manager, have it make the files available before `imp-host` starts.
2. Add the corresponding paths to your host module. Omit entries for features you do not use.

   ```nix
   services.imp = {
     tailscaleAuthKeyFile = "/var/lib/imp-host/secrets/tailscale-authkey";
     backupPasswordFile = "/var/lib/imp-host/secrets/backup-password";
     dnsApiTokenFile = "/var/lib/imp-host/secrets/dns-api-token";
     environmentFile = "/var/lib/imp-host/secrets/imp-host.env";
   };
   ```

   Use literal `KEY=value` lines in `environmentFile`. Quotes stay in the value and variables do not
   expand. For [backups](./backups.md#set-up-and-check-a-backup), put the restic password in
   `backupPasswordFile` and the repository and its credentials in `environmentFile`. A missing or
   empty password file disables backups when that path is configured. An unreadable
   `environmentFile` prevents startup.

3. Apply the paths with your next rebuild. To apply changes to the environment file, backup password
   or Tailscale key later, run `sudo systemctl restart imp-host`. The module reads the source files
   at startup and stages the copies under `/run/imp-host` without storing values in Podman's
   container configuration.

### The Tailscale key

Put a [tagged auth key](./tailscale.md#how-it-works) in `tailscaleAuthKeyFile` when you first
connect the host to the tailnet. For [Headscale](./tailscale.md#headscale), use a tagged pre-auth
key and set `settings.IMP_TAILSCALE_LOGIN_SERVER`. An existing node can start from saved state
without a key. If the node needs to join again and the key is missing or rejected, the host can run
without tailnet access. Put a valid key in the file and restart `imp-host`, then check the Tailscale
status in `impz info`.

### The DNS API token

For [HTTPS](./https.md#set-it-up), put the DNS token in `dnsApiTokenFile` and remove
`IMP_DNS_API_TOKEN` from `environmentFile` before you rebuild. To rotate the token, replace the
source file. The module stages the new token without restarting the host. If the file watch misses
the change, the timer retries every five minutes. Run
`sudo systemctl start imp-host-dns-token.service` to stage the token now. If the source file is
missing or empty, the host keeps using the last staged token. If the host has no staged token, it
waits for one before issuing certificates or updating DNS.

## What it sets

Keep the NixOS firewall enabled to filter inbound traffic. If you want the impz SSH-only firewall,
set `services.imp.hostFirewall = "own"` and disable the NixOS firewall. If you use nftables, leave
`networking.nftables.flushRuleset` off to keep Podman's rules across reloads.

For [public imps](./https.md#public-imps), set up [HTTPS](./https.md#set-it-up) before adding
`services.imp.settings.IMP_PUBLIC_IP`. Set `services.imp.publicPorts = [ "443:7443" "80:7480" ]` and
allow TCP ports 443 and 80 in the NixOS firewall. If nftables filters forwarded traffic, the module
admits traffic from the bridge that `imp-host` uses. With impz IPv6 disabled, that is the shared
`podman0` bridge.

Use `services.imp.egressDeny` for addresses that public imps must avoid and that the host's startup
address check misses. See the
[public egress policy](../architecture/network/guest-networking.md#egress-and-dns). To block
destinations reached through the host from the Podman bridges, set `services.imp.forwardDeny` to the
destination ranges and enable `networking.nftables`. Replies to connections started from those
ranges can still pass.

### IPv6

1. Before setting `services.imp.ipv6.enable = true`, make sure the host will keep its IPv6 default
   route when Podman enables forwarding. Use a static `networking.defaultGateway6`, or keep router
   advertisements on the uplink. For systemd-networkd, set `services.imp.ipv6.uplink` and
   `networkConfig.IPv6AcceptRA = true` on the network whose `matchConfig.Name` matches that uplink.
   If the kernel handles advertisements, set `ipv6.routerAdverts = "kernel"` under `services.imp`
   and set `ipv6.uplink`. If dhcpcd runs on the uplink, disable its router solicitations with
   `networking.dhcpcd.IPv6rs = false`. If your network client handles advertisements with forwarding
   enabled, set `services.imp.ipv6.routerAdverts = "handled"`.
2. Set `services.imp.ipv6.enable = true`. After your next rebuild, check `ip -6 route show default`
   once the old advertisement expires. Expect a default route via the uplink.
3. If you filter forwarding, allow any other containers on `podman0` that still need to send traffic
   through the host. With IPv6 enabled, the module's accept rule covers `br-imphost`. If you later
   turn IPv6 off, expect imps with an IPv6 prefix to cold boot.

## Reinstall without losing the pool

1. Before reinstalling, record `networking.hostId`, `services.imp.zfs.pool` and
   `services.imp.zfs.root`. Save the secret files separately so you can restore them outside the
   store.
2. Formatting the pool's disks destroys the imps and host state on the pool. Exclude those disks
   from any formatting step. If you use disko, leave those disks out of the reinstall layout.
3. Reuse the recorded settings and restore the secret files before starting impz. The module imports
   the existing pool if it manages the import. Using the same dataset keeps the daemon database with
   the imps and preserves the default Tailscale state.
4. Run `sudo podman exec imp-host impz ls` and check for your existing imps. If the pool imports but
   your imps are missing, check the dataset before you create any new imps. If the database was lost
   or restored from an older copy, see [storage cleanup](./operations.md#storage-cleanup).

## The Pulumi plugin

If you run [the impz Pulumi provider](../../packages/pulumi/README.md) on x86-64 NixOS, build the
plugin with impz's flake. The published Linux binary expects a loader at
`/lib64/ld-linux-x86-64.so.2`. The Nix build points it at the loader in the Nix store.

1. Replace `<version>` with the version of `@impz/pulumi` in your program. Leave off the leading
   `v`. Run the command and copy the release archive's `hash` from the JSON output.

   ```sh
   nix store prefetch-file --json \
     'https://github.com/zgeoff/impz/releases/download/v<version>/pulumi-resource-impz-v<version>-linux-amd64.tar.gz'
   ```

2. Add the plugin to the NixOS configuration of the machine that runs Pulumi. Use the same version
   and the hash from the preceding step.

   ```nix
   ({ pkgs, ... }: {
     environment.systemPackages = [
       (imp.lib.mkPulumiPlugin {
         inherit pkgs;
         version = "<version>";
         hash = "<hash>";
       })
     ];
   })
   ```

3. Rebuild and run `command -v pulumi-resource-impz` in the environment that runs Pulumi. Expect the
   packaged executable on `PATH`. Run `pulumi preview` for your project. If Pulumi tries to use the
   unpatched plugin, check that the Pulumi process sees the same `PATH` and that
   [plugin discovery on PATH](https://www.pulumi.com/docs/iac/cli/environment-variables/#pulumi_ignore_ambient_plugins)
   is enabled.

## Test it

If you change the module itself, run `nix flake check` from the repository checkout. The VM check
needs nested KVM. See the [development runbook](../runbooks/development.md) for CI.
