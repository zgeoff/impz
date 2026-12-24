# Install impz

Install impz on an x86-64 Linux server. Connect through the CLI or dashboard over a tailnet or an
SSH forward. On NixOS, follow the [module guide](./nixos.md). For source builds and tests, see the
[development runbook](../runbooks/development.md).

## Bootstrap a server

1. Use x86-64 Ubuntu 24.04 or 26.04, or Debian 13. Check for `/dev/kvm` and kernel support for the
   iptables `rpfilter` and `addrtype` matches. Enable nested virtualization if you use a VM.
   Bootstrap refuses WSL.
2. Run `lsblk -f` and choose an empty disk or partition for `--data-device`. If you have one disk,
   use `--loop-file /srv/imp.xfs`. If `/var/lib/imp` is an XFS mount with reflink, omit the storage
   flags. To use a ZFS pool, see [ZFS](#zfs).
3. Choose whether bootstrap or your platform manages the [firewall](#firewall). Bootstrap normally
   replaces active UFW or firewalld rules with its own inbound rules. If your platform manages the
   firewall, add `--host-firewall none` to both bootstrap commands.
4. Download the bootstrap script from the release you intend to run. Run bootstrap as root. If you
   use sudo over SSH, run bootstrap with `sudo --preserve-env=SSH_CONNECTION` so it can find your
   SSH port.

   <!-- x-release-please-start-version -->

   ```sh
   curl -fsSLO --retry 5 https://raw.githubusercontent.com/zgeoff/impz/v9.0.0-rc.10/deploy/bootstrap.sh
   ```

   <!-- x-release-please-end -->

5. Preview the install with your device path. For tailnet access, add the
   [Tailscale key](#the-tailscale-key) to both commands.

   ```sh
   bash bootstrap.sh --dry-run --data-device /dev/nvme1n1
   ```

   Review the storage and firewall changes. For a host still running under Docker, follow the
   [upgrade procedure](./operations.md#upgrade).

6. Bootstrap can format the chosen device and change the inbound firewall. Apply the plan.

   ```sh
   bash bootstrap.sh --yes --data-device /dev/nvme1n1
   ```

   Expect bootstrap to run a command in an imp. On timeout, check `journalctl -u imp-host -e` and
   registry access. If the RAM budget check fails,
   [set the RAM budget](./operations.md#the-ram-budget).

### ZFS

1. If you have a pool, import it first. For a pool named `fast`, use `--storage zfs --zfs-pool fast`
   in both commands. To create a pool, use `--storage zfs --data-device <empty-device>`.
2. Leave `/var/lib/imp` unmounted on the host. Expect bootstrap to create a dataset such as
   `fast/imp` with `mountpoint=legacy` for the container to mount. If impd refuses to start because
   of the ZFS short-copy bug, upgrade the host's ZFS module.

### The Tailscale key

1. Create a tagged, non-ephemeral key using the [Tailscale guide](./tailscale.md). Keep the key in a
   root-only file on the server. Pass its path with `--tailscale-authkey-file` when you run
   bootstrap.
2. After bootstrap reports that the node is running, you can remove the source key file. The host
   container uses the node state under `/var/lib/imp/tailscale` on subsequent starts. Bootstrap
   clears the key in its env file and restarts the container when the image supports starting from
   saved state alone. If you roll back to an image that requires a key at startup, supply a fresh
   key before restarting it.

### Firewall

If you use bootstrap's firewall, run the preview from your normal SSH connection. If bootstrap
cannot find your SSH port, check that you preserved `SSH_CONNECTION`. To keep an additional port
open, pass `--ssh-port`. The release unit publishes the API and proxy on host loopback. To publish a
guest on the internet, follow the [public imp guide](./https.md#public-imps).

If your platform manages the firewall, block access from the Podman bridge to host services that
imps must not reach. If you pass `--host-firewall none` on a previously bootstrapped server,
bootstrap removes the firewall table and service it installed.

### IPv6

1. Run `ip -6 route show default`. On the first run, bootstrap enables guest IPv6 if the default
   route uses an interface with a global IPv6 address.
2. If your route comes from router adverts, keep accepting them when Podman turns on IPv6
   forwarding. Bootstrap sets `accept_ra=2` when the kernel accepts adverts with `accept_ra=1`. If a
   network client handles adverts, configure it to keep them. For systemd-networkd, set
   `IPv6AcceptRA=yes`. Once the client keeps the route with forwarding enabled, rerun with
   `--ipv6 on --ra-handled`.
3. Check the default route on the host and with `podman exec imp-host ip -6 route show default`. If
   the host relies on adverts, check again after the original route would have expired. If you later
   disable guest IPv6 with `--ipv6 off`, imps with an IPv6 prefix must boot cold. See
   [guest networking](../architecture/network/guest-networking.md#inside-link-and-outside-addresses).

### Test it

Use the [development runbook](../runbooks/development.md#ci) for the automated bootstrap tests.

## Run the release image by hand

Use an x86-64 Linux server with KVM and rootful Podman. Unpack the release's source archive and run
these steps as root from the archive's top directory.

1. [Verify the release](#verify-release-artifacts). Pull the versioned release image from
   `ghcr.io/zgeoff/imp-host`. Set `IMP_HOST_IMAGE` to override the unit's release tag.
2. Mount a reflink-enabled XFS filesystem at `/var/lib/imp` and add the mount to `/etc/fstab` with
   `nosuid`. The release image requires reflink on XFS. If you need to create the filesystem, choose
   a device you can erase. Run `mkfs.xfs -m reflink=1 <device>` to erase it and create the
   filesystem. If you use ZFS, load the host module and prepare a dataset with `mountpoint=legacy`.
   In the next step, set `IMP_STORAGE_BACKEND=zfs` and set `IMP_ZFS_ROOT` to that dataset.
3. Copy the env template. Review its RAM budget and add a Tailscale key only if you want to join a
   tailnet.

   ```sh
   install -D -m 0600 deploy/imp-host.env.example /etc/imp/imp-host.env
   ```

   If you want [IPv6](#ipv6), check router adverts first. Set `IMP_HOST_NETWORK=--network imp-host`
   and choose an unused local /64 for `IMP_HOST_SUBNET6`. The unit creates the Podman network.

4. Install the unit and its seccomp profile. Start the service.

   ```sh
   install -D -m 0644 deploy/imp-host.seccomp.json /etc/imp/imp-host.seccomp.json
   install -m 0644 deploy/imp-host.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now imp-host
   ```

5. Run `podman exec imp-host impz info --human`. If impd returns no host information, read
   `journalctl -u imp-host -e`.

### Verify release artifacts

1. Verify the container image. Use the release version without the leading `v`.

   ```sh
   gh attestation verify oci://ghcr.io/zgeoff/imp-host:<version> -R zgeoff/impz
   ```

2. For a standalone binary or a guest artifact, download `SHA256SUMS` and the asset from the same
   release. From the download directory on Linux, run `sha256sum -c --ignore-missing SHA256SUMS` and
   look for `OK` beside the asset. Verify provenance against the release workflow. This example
   checks the x86-64 Linux CLI. For a release before 9.0.0, leave out `--signer-workflow`.

   ```sh
   gh attestation verify impz-linux-x64 -R zgeoff/impz \
     --signer-workflow zgeoff/tools/.github/workflows/release-assets.yml
   ```

## Connect from the CLI

1. Install the CLI on your arm64 or x86-64 Linux or macOS workstation. In the command below, set
   `IMP_INSTALL_VERSION` to the release your host runs. It starts as the release in the
   [bootstrap steps](#bootstrap-a-server).

   <!-- x-release-please-start-version -->

   ```sh
   curl -fsSL --retry 5 https://raw.githubusercontent.com/zgeoff/impz/main/install.sh | IMP_INSTALL_VERSION=9.0.0-rc.10 sh
   ```

   <!-- x-release-please-end -->

   If your host runs the latest full release, you can use Homebrew. The tap has no release
   candidates.

   ```sh
   brew install zgeoff/tap/impz
   ```

   Always keep the CLI and the host on the same major version. A major release can change the API,
   and a CLI of another major version can hide why a call failed.

   The script checks the release checksum before installing. If you have `gh` installed and are
   logged in, the script also checks provenance. Run `impz --version`, and check that it prints your
   host's release. If your shell cannot find the binary installed by the script, add
   `$HOME/.local/bin` to `PATH`.

2. Choose the API address. On a server joined to your tailnet, use its tailnet name and port `7070`,
   or the [configured HTTPS API address](./https.md). For a local-only server, connect on the server
   at `http://localhost:7070` or forward the port from your workstation with
   `ssh -L 7070:127.0.0.1:7070 <server>` and keep the SSH session open.
3. Get a [scoped token](./tokens.md) for the work you want to do, or read the root token from
   `/var/lib/imp/token` on the server. Replace `http://sandbox:7070` with your API address and enter
   the token at the prompt.

   ```sh
   impz login http://sandbox:7070
   impz list --human
   ```

   Expect a table of imps. On a fresh server, the table has no rows. If you log in but later connect
   to another host or get an authorization error, check which URL and token the CLI used.

### CLI credential precedence

The CLI uses the first match below. Empty environment variables count as unset.

1. With `--host <name>`, use that saved host's URL and token.
2. With `IMP_HOST`, use that saved host's URL and token.
3. With `IMP_URL`, use that URL and `IMP_TOKEN` if set.
4. With a current saved host, use its URL and token. If set, `IMP_TOKEN` replaces the saved token.
5. Otherwise, use `http://localhost:7070` and `IMP_TOKEN` if set. Fall back to
   `~/.config/impz/token`.

Find saved hosts in `~/.config/impz/config.json`. If you set `XDG_CONFIG_HOME`, look in its `impz`
directory for both files. To choose among saved hosts or run across them, see
[multiple hosts](./hosts.md).

## Open the dashboard

1. Open the [API address](#connect-from-the-cli) in your browser with `/ui/` appended. If the page
   cannot connect, check the address and your SSH forward or tailnet connection.
2. Enter your impd token if prompted. If you match a tailnet identity rule, you can sign in without
   a token. Expect to see the imps you can access. See
   [caller identity](../architecture/access/authorization.md#caller-identity) for how sessions work.

## Change host settings

1. Edit `/etc/imp/imp-host.env` on the server. Write one `KEY=value` per line and keep the file at
   mode `0600`. Use the [env template](../../deploy/imp-host.env.example) for deployment settings
   and the [daemon config](../../services/daemon/src/config.ts) for impd defaults. On NixOS, use
   [the module's settings](./nixos.md#the-env-file).
2. Run `systemctl restart imp-host` to apply the env file. Then run `podman exec imp-host impz info`
   to verify the connection. If impd fails to start, check the journal for the rejected setting. If
   you edited the systemd unit, run `systemctl daemon-reload` before restarting.

For [backups](./backups.md), set `IMP_BACKUP_REPOSITORY` and your provider's credentials, such as
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for S3. Put the password under `/etc/imp` and name
its path in `IMP_BACKUP_PASSWORD_FILE`. The container mounts that directory read-only.

If an [image add or build](./images.md) fails while fetching the builder, check registry access for
`IMP_BUILD_IMAGE`. Pin any override by digest. Add your default guest image before setting
`IMP_DEFAULT_IMAGE`. impd falls back to Ubuntu while that image is missing.

### Reserve huge pages

1. Check that the host has `/dev/userfaultfd`. Size the pool for the fixed-memory imps you expect to
   be awake at once. Leave room for a boot template for the largest of those imps. Follow the
   [guest memory guide](../architecture/guests/memory.md#huge-pages-and-priority-ram) to budget
   ordinary RAM outside the pool.
2. Reserve the pool on the host. For 8 GiB, reserve 4096 pages of 2 MiB. On NixOS, set
   `boot.kernel.sysctl."vm.nr_hugepages"` to reserve the pages.

   ```sh
   echo 'vm.nr_hugepages = 4096' | sudo tee /etc/sysctl.d/60-imp-hugepages.conf
   sudo sysctl --system
   ```

3. Run `grep -E 'Hugepagesize|HugePages_(Total|Free)' /proc/meminfo`. Expect `Hugepagesize` of 2048
   kB and a total of 4096 pages in this example. If fragmentation leaves the pool smaller, reserve
   the pages at boot with `hugepagesz=2M hugepages=4096`.
4. Set `IMP_HUGE_PAGES=2M` and restart `imp-host`. On NixOS, put the setting in
   `services.imp.settings` so the module passes the device through. Boot a fixed-memory imp with an
   even number of MiB and check that the free page count falls. If boot or wake fails, check the
   device in the container and the free pages on the host. When you set `IMP_WARM_CAP_MIB`, leave
   enough ordinary RAM for the page cache in addition to the pool and any ZFS ARC.

To put elastic imps on the pool too, also set `IMP_ELASTIC_POOL_PAGES=on` and restart `imp-host`.
Keep `IMP_HUGE_PAGES=2M`, because impd refuses to start without it while that setting is on. Size
the pool for the memory you expect the awake elastic imps to use at once, plus your fixed imps. impd
counts an elastic imp's base memory plus what it has plugged. An imp with 1024 MiB of memory and a
4096 MiB maximum counts 1024 MiB until it grows. Add up:

- the memory of the fixed imps awake at once;
- the base memory of the elastic imps awake at once;
- the growth you expect those elastic imps to hold at once, in steps of 256 MiB;
- the part of `IMP_PRIORITY_RAM_MIB` that awake priority imps on the pool don't already count;
- the memory of a boot template for the largest fixed imp, as in step 1.

Take 12 awake elastic imps of 1024 MiB that may each grow to 3072 MiB, beside fixed imps that use
3072 MiB. Before any boot template or priority share, they need 12 × 1024 + 3072 = 15360 MiB. On
that pool all 12 can be awake and none can grow. For 4 of them at their maximum at once, add 4 ×
2048 MiB, which makes 23552 MiB, or 11776 pages. For all 12 at their maximum, reserve 39936 MiB, or
19968 pages. Sleeping an imp needs no spare pool, unless impd can't copy the memory that the imp
last woke from.

When every imp grows at once, the pool runs out before their maximums. impd then refuses further
grows and logs `no room to grow it`. A guest refused this way reclaims, swaps or runs out of memory
inside, so its programs slow down or are killed, as on any full machine. Reserve a larger pool if
you see the line often.

The host needs the `hugetlb` cgroup controller, which impd uses to cap each VM at what it is
charged. Without it, impd logs `no hugetlb cgroup controller` at start and counts the full maximum
of each awake elastic imp on the pool.

When the pool can't hold an elastic imp's memory, impd cold boots the imp outside the pool and logs
`booting off the huge page pool`. While the pool lacks room for an imp that sleeps on it, impd
refuses to wake the imp, which stays asleep with its memory. An elastic imp that booted before you
turned the setting on keeps its old pages until you stop and start it. To take elastic imps off the
pool again, unset `IMP_ELASTIC_POOL_PAGES`, restart `imp-host`, and stop and start each one.

To return to ordinary pages, unset `IMP_HUGE_PAGES` and `IMP_ELASTIC_POOL_PAGES`, and restart
`imp-host`.
