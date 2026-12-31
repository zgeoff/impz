# syntax=mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# imp host container: impd, Firecracker and tailscaled. It needs no Docker
# engine: oci-fetch reads the builder image from its registry.
# Run with the privileges of deploy/imp-host.args.json, not --privileged
# (docs/architecture/isolation.md#host-container), and its own network namespace.
#
# Build from the repo root (.dockerignore keeps outputs and data out):
#
#   docker build -f host/Dockerfile --target dev .   runtime + bun; impd runs
#                                                    from the repo at /src
#   scripts/release/build-release.sh                            the release image: impd,
#                                                    the CLI, the guest kernel
#                                                    and the system drive baked in
#
# Every input is pinned by version and digest, so a rebuild gets the same
# bits. To bump one, change the version and its digest together. Bun matches
# packageManager in package.json. Each base comes from mirror.gcr.io, Google's
# cache of Docker Hub, because Docker Hub answers CI's anonymous pulls from a
# shared runner address with 429 Too Many Requests.
FROM mirror.gcr.io/oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun

# --- ksm-exec: starts Firecracker so KSM may merge its guest memory, when
# IMP_KSM is on (docs/architecture/guests/memory.md#ram-charges) ---
FROM mirror.gcr.io/library/golang:1.26.8-trixie@sha256:eae2aaa6add2936cbf350dd0d2628b363461542f0c4b3c0b558957e0f2997379 AS ksm-exec
WORKDIR /src/ksm-exec
COPY host/ksm-exec/go.mod host/ksm-exec/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY host/ksm-exec/*.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o /out/ksm-exec .

# --- uffd-handler: serves a 2 MiB guest's memory on demand, when
# IMP_HUGE_PAGES is 2M (docs/architecture/guests/memory.md#huge-pages-and-priority-ram) ---
FROM mirror.gcr.io/library/golang:1.26.8-trixie@sha256:eae2aaa6add2936cbf350dd0d2628b363461542f0c4b3c0b558957e0f2997379 AS uffd-handler
WORKDIR /src/uffd-handler
COPY host/uffd-handler/go.mod host/uffd-handler/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY host/uffd-handler/*.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o /out/uffd-handler .

# --- oci-fetch: reads impd's builder image from its registry, with no
# Docker engine (docs/architecture/guests/boot.md#image-disks) ---
FROM mirror.gcr.io/library/golang:1.26.8-trixie@sha256:eae2aaa6add2936cbf350dd0d2628b363461542f0c4b3c0b558957e0f2997379 AS oci-fetch
WORKDIR /src/oci-fetch
COPY host/oci-fetch/go.mod host/oci-fetch/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY host/oci-fetch/*.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o /out/oci-fetch .

# --- runtime: what every host container needs, dev or release ---
# Name the tag by its version, such as 13.7-slim. Renovate can't date a codename tag such as
# trixie-slim, so it never updates one.
FROM mirror.gcr.io/library/debian:13.7-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a AS runtime

ARG FIRECRACKER_VERSION=v1.17.0
# sha256 of firecracker-${FIRECRACKER_VERSION}-x86_64.tgz, as in the release's .sha256.txt
ARG FIRECRACKER_SHA256=06094a1108ae9e82aa4c23a775aa92758f53f1175d422270d9d6162cb9ade558
ARG DEBIAN_FRONTEND=noninteractive
# off-host backups (docs/architecture/storage/backups.md); sha256 of
# restic_${RESTIC_VERSION}_linux_amd64.bz2, as in the release's SHA256SUMS
ARG RESTIC_VERSION=0.19.1
ARG RESTIC_SHA256=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg \
      xfsprogs e2fsprogs libarchive13t64 squashfs-tools \
      iproute2 iptables nftables conntrack procps util-linux kmod jq bzip2 sqlite3 \
 && rm -rf /var/lib/apt/lists/*

# The zfs userland, 2.4 from trixie-backports (contrib), to match the module
# Ubuntu 26.04 hosts ship; trixie itself has 2.3. Backports drop a version
# once a newer one lands, so it comes from a dated snapshot, pinned. Only the
# userland: the module comes from the host kernel through /dev/zfs, and impd
# refuses a different major version.
# check-valid-until=no: a snapshot's Release file expires after a week.
ARG ZFS_SNAPSHOT=20261001T000000Z
ARG ZFS_VERSION=2.4.4-1~bpo13+1
RUN echo "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${ZFS_SNAPSHOT} trixie-backports contrib" \
      > /etc/apt/sources.list.d/zfs-backports.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends -t trixie-backports "zfsutils-linux=${ZFS_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

# Tailscale from its upstream apt repo, at a pinned version: 1.106.3 breaks the e2e tailnet, where a
# member on 1.104 cannot reach the host (no relay, ping gets no answer). Renovate bumps it in one
# pull request with the tailnet's test client in scripts/dev/headscale-images.ts.
ARG TAILSCALE_VERSION=1.104.7
RUN curl -fsSL --retry 5 https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
 && curl -fsSL --retry 5 https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "tailscale=${TAILSCALE_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

# the pipe feeds echo into `sha256sum -c`, where only the check can fail
# hadolint ignore=DL4006
RUN curl -fsSL --retry 5 -o /tmp/firecracker.tgz "https://github.com/firecracker-microvm/firecracker/releases/download/${FIRECRACKER_VERSION}/firecracker-${FIRECRACKER_VERSION}-x86_64.tgz" \
 && echo "${FIRECRACKER_SHA256}  /tmp/firecracker.tgz" | sha256sum -c - \
 && tar -xzf /tmp/firecracker.tgz -C /tmp \
 && install -m 0755 "/tmp/release-${FIRECRACKER_VERSION}-x86_64/firecracker-${FIRECRACKER_VERSION}-x86_64" /usr/local/bin/firecracker \
 && install -m 0755 "/tmp/release-${FIRECRACKER_VERSION}-x86_64/jailer-${FIRECRACKER_VERSION}-x86_64" /usr/local/bin/jailer \
 && rm -rf /tmp/release-* /tmp/firecracker.tgz

COPY --from=ksm-exec /out/ksm-exec /usr/local/bin/ksm-exec
COPY --from=oci-fetch /out/oci-fetch /usr/local/bin/oci-fetch
COPY --from=uffd-handler /out/uffd-handler /usr/local/bin/uffd-handler

# the pipe feeds echo into `sha256sum -c`, where only the check can fail
# hadolint ignore=DL4006
RUN curl -fsSL --retry 5 -o /tmp/restic.bz2 "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2" \
 && echo "${RESTIC_SHA256}  /tmp/restic.bz2" | sha256sum -c - \
 && bunzip2 -c /tmp/restic.bz2 >/usr/local/bin/restic \
 && chmod 0755 /usr/local/bin/restic \
 && rm /tmp/restic.bz2

COPY host/scripts/ /usr/local/lib/imp/
# tailscale-up.sh starts tailscaled from saved node state with no key, so
# deploy/bootstrap.sh may blank a spent key in the env file.
LABEL imp.tailscale-keyless="1"
# Runs without --privileged under deploy/imp-host.service's privileges, and
# needs no Docker socket; deploy/upgrade.sh refuses an image without this
# once the unit gives imp-host none.
LABEL imp.host-contract="no-docker"
COPY host/entrypoint.sh /usr/local/bin/imp-entrypoint

EXPOSE 7070 7080
# CMD, not ENTRYPOINT: the build scripts run their own commands in this image.
CMD ["/usr/local/bin/imp-entrypoint"]

# --- dev: impd runs from the repo mounted at /src (scripts/dev/dev.sh) ---
FROM runtime AS dev
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

# --- kernel-builder: the guest kernel toolchain (kernel/build.sh uses it too) ---
# Ubuntu 22.04 gives gcc 11, the same compiler as Firecracker's CI config. The
# apt sources point at a dated snapshot, so the toolchain stays the same
# until UBUNTU_SNAPSHOT changes, and so does the kernel it builds.
# Bump the image digest and UBUNTU_SNAPSHOT together, by hand, and build this
# stage: apt upgrades the image's packages to the snapshot's but never
# downgrades them, so an image newer than the snapshot fails the install on
# libc6. renovate.json turns off digest updates for this FROM for that reason.
FROM mirror.gcr.io/library/ubuntu:22.04@sha256:076e7bf82319619f28dd0aa9c02ab34b055ad37100395b4f49a2ffba04fb5e11 AS kernel-builder

ARG UBUNTU_SNAPSHOT=20261001T000000Z
ARG DEBIAN_FRONTEND=noninteractive

# The snapshot is served over https only, so ca-certificates comes from the
# live archive first; it holds CA roots, nothing that reaches the kernel.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && printf 'deb https://snapshot.ubuntu.com/ubuntu/%s jammy%s main universe\n' \
      "$UBUNTU_SNAPSHOT" "" "$UBUNTU_SNAPSHOT" -updates "$UBUNTU_SNAPSHOT" -security \
      > /etc/apt/sources.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential bc bison flex libelf-dev libssl-dev python3 cpio kmod xz-utils curl \
 && rm -rf /var/lib/apt/lists/*

# --- kernel: vmlinux (x86_64) or arm64/Image from kernel/build.sh, kernel/version
# and the config files only, so a change anywhere else never reruns the long
# build. The script runs here as in kernel/build.sh's own container (kernel/ at
# /k), so both builds give the same kernel. --platform linux/arm64 builds the
# arm64 one, natively on an arm64 builder. The kernel lands in /k/pick under
# the name its release asset has: vmlinux or Image-arm64. ---
FROM kernel-builder AS kernel
ARG TARGETARCH
WORKDIR /k
COPY kernel/version kernel/build.sh ./
RUN ./build.sh --fetch && rm -f .build/linux-*.tar.xz
COPY kernel/config-base kernel/config-base-arm64 kernel/base-drops-ok kernel/docker.fragment kernel/make-vmlinux.sh ./
# Empty JOBS means every core; scripts/release/check-reproducible.sh varies it.
ARG JOBS=
RUN if [ "$TARGETARCH" = arm64 ]; then arch=arm64 from=arm64/Image to=Image-arm64; else arch=x86_64 from=vmlinux to=vmlinux; fi \
 && GUEST_ARCH=$arch ./build.sh --in-builder \
 && mkdir /k/pick && cp "/k/out/$from" "/k/pick/$to" \
 && rm -rf /k/.build

# --- agent: the static guest agent and the system drive that holds it.
# scripts/release/build-system-drive.sh builds the same stage for the dev
# instance. ---
FROM mirror.gcr.io/library/golang:1.26.8-trixie@sha256:eae2aaa6add2936cbf350dd0d2628b363461542f0c4b3c0b558957e0f2997379 AS agent

ARG DEBIAN_SNAPSHOT=20261001T000000Z
ARG DEBIAN_FRONTEND=noninteractive
# the architecture this stage builds for: --platform sets it, and the Go build,
# the musl headers and the drive's name follow it
ARG TARGETARCH
# mksquashfs from a dated snapshot: the drive's bytes depend on its version.
# check-valid-until=no: a snapshot's Release file expires after a week.
# musl-tools and bzip2 from there too: they build busybox, with the
# image's gcc, pinned by its digest.
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && echo "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie main" \
      > /etc/apt/sources.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends squashfs-tools musl-tools bzip2 \
 && rm -rf /var/lib/apt/lists/*

# busybox, static on musl, for `impz exec --agent` (host/busybox.config). musl
# has no kernel headers of its own, so it borrows the system's. A fixed
# SOURCE_DATE_EPOCH and no config timestamp keep the build date out of the
# binary. Before the agent's sources, so a change to them never rebuilds it;
# a new Go image does, with its gcc, and changes the binary's bytes.
# busybox 1.37's SHA hardware paths are x86-only, and fail to compile
# elsewhere, so an arm64 build turns them off.
ARG BUSYBOX_VERSION=1.37.0
ARG BUSYBOX_SHA256=3311dff32e746499f4df0d5df04d7eb396382d7e108bb9250e7b519b837043a4
COPY host/busybox.config /tmp/busybox.config
ARG JOBS=
# the build runs in the source tree it unpacks, which no WORKDIR can name
# before the download; the pipe feeds echo into `sha256sum -c`
# hadolint ignore=DL3003,DL4006
RUN triple=$(gcc -dumpmachine) \
 && m=/usr/include/${triple%-gnu}-musl \
 && ln -s /usr/include/linux /usr/include/asm-generic /usr/include/mtd "$m/" \
 && ln -s "/usr/include/$triple/asm" "$m/asm" \
 && curl -fsSL --retry 3 -o /tmp/busybox.tar.bz2 "https://busybox.net/downloads/busybox-${BUSYBOX_VERSION}.tar.bz2" \
 && echo "${BUSYBOX_SHA256}  /tmp/busybox.tar.bz2" | sha256sum -c - \
 && tar -xjf /tmp/busybox.tar.bz2 -C /tmp \
 && cd "/tmp/busybox-${BUSYBOX_VERSION}" \
 && cp /tmp/busybox.config .config \
 && { [ "$(uname -m)" = x86_64 ] || sed -i -E 's/^CONFIG_(SHA1|SHA256)_HWACCEL=y$/# CONFIG_\1_HWACCEL is not set/' .config; } \
 && SOURCE_DATE_EPOCH=0 KCONFIG_NOTIMESTAMP=1 make CC=musl-gcc -j"${JOBS:-$(nproc)}" busybox \
 && mkdir -p /out/busybox \
 && install -m 0755 busybox /out/busybox/busybox \
 && ./busybox --list >/out/busybox/applets \
 && cd / && rm -rf /tmp/busybox*

WORKDIR /src/agent
COPY agent/go.mod agent/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY agent/ ./
# -buildvcs=false and -trimpath keep git state and paths out of the binaries.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH="$TARGETARCH" go build -buildvcs=false -trimpath -ldflags='-s -w' -o /out/imp-agent ./cmd/imp-agent

# The drive is mounted read-only as the root of the agent's world, so its
# mountpoints must exist in it: /user takes the user disk. /bin holds
# busybox and a link per applet. Fixed times and one processor make the drive
# the same bytes for the same agent, so an upgrade that leaves the agent
# alone keeps every snapshot valid.
RUN d=$(mktemp -d) && chmod 755 "$d" \
 && if [ "$TARGETARCH" = arm64 ]; then drive=imp-system-arm64.squashfs; else drive=imp-system.squashfs; fi \
 && mkdir -p "$d/dev" "$d/proc" "$d/sys" "$d/run" "$d/user" "$d/bin" \
 && cp /out/imp-agent "$d/imp-agent" \
 && cp /out/busybox/busybox "$d/bin/busybox" \
 && while read -r applet; do [ "$applet" = busybox ] || ln -s busybox "$d/bin/$applet"; done </out/busybox/applets \
 && rm -rf /out/busybox \
 && mksquashfs "$d" "/out/$drive" -all-root -noappend -quiet -no-progress -comp zstd \
      -no-xattrs -mkfs-time 0 -all-time 0 -processors 1 \
 && rm -rf "$d"

# --- system-drive: the agent binaries and the drive, for `--output`
# (scripts/release/build-system-drive.sh) ---
FROM scratch AS system-drive
COPY --from=agent /out/ /

# --- system-files: the guest kernel and the system drive, for `--output`
# (scripts/release/check-reproducible.sh, release assets) and the release image ---
FROM scratch AS system-files
COPY --from=kernel /k/pick/ /
COPY --from=agent /out/*.squashfs /

# --- compile: impd and the impz CLI as standalone binaries ---
FROM bun AS compile
WORKDIR /src
COPY package.json bun.lock bunfig.toml ./
# patchedDependencies: bun install applies these
COPY patches/ patches/
COPY apps/ apps/
COPY services/ services/
COPY libs/ libs/
COPY adapters/ adapters/
COPY testing/ testing/
COPY scripts/package.json scripts/package.json
# --ignore-scripts: the root prepare script installs git hooks. No
# --production: the CLI builds @impz/client from source, and the client
# bundles @impz/api for npm, so it lists it only as a devDependency. The
# binaries carry only what they import, so dev dependencies never ship.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts

# No --target: the image's own bun (linux x64, glibc) becomes the runtime,
# which matches the debian runtime stage and needs no download.
# --external cpu-features: ssh2 loads this optional native module in a
# try/catch, and --ignore-scripts leaves its .node file unbuilt.
RUN bun build --compile --external cpu-features services/daemon/src/main.ts --outfile /out/impd \
 && bun build --compile apps/cli/src/main.ts --outfile /out/impz

# --- dashboard: the web dashboard's static files. Its own stage: the build
# needs the dev dependencies (vite) that the compile stage leaves out. ---
FROM bun AS dashboard
WORKDIR /src
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY patches/ patches/
COPY apps/ apps/
COPY services/ services/
COPY libs/ libs/
COPY adapters/ adapters/
COPY testing/ testing/
COPY scripts/package.json scripts/package.json
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts
RUN bun run --cwd apps/dashboard build

# --- release: the runtime with everything baked in; nothing from the repo
# is mounted. The default target. impd reports its package.json version;
# IMP_VERSION only labels the image (scripts/release/build-release.sh sets it). ---
FROM runtime AS release

ARG IMP_VERSION=unknown
LABEL org.opencontainers.image.title="imp-host" \
      org.opencontainers.image.description="imp host: impd, Firecracker and tailscaled" \
      org.opencontainers.image.source="https://github.com/zgeoff/impz" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${IMP_VERSION}"

COPY --from=system-files / /usr/local/share/imp/
COPY --from=compile /out/impd /out/impz /usr/local/bin/
COPY --from=dashboard /src/apps/dashboard/dist /usr/local/share/imp/dashboard
# deploy/bootstrap.sh and deploy/upgrade.sh install the units and seccomp
# profile of the image they run; a host on an older release gets upgrade.sh
# and restore-db.sh, with the lib/host-env.sh they source, from here (docs/guides/operations.md)
COPY deploy/imp-host.service deploy/imp-host.seccomp.json deploy/upgrade.sh \
     deploy/restore-db.sh /usr/local/share/imp/deploy/
# upgrade.sh reads from the new image which open work and moves that image cannot finish
COPY deploy/lib/host-env.sh deploy/lib/record-upgrade-copy.sh \
     services/daemon/src/platform/db/operations/dropped-work.json \
     services/daemon/src/platform/db/migrations/open-moves.sql /usr/local/share/imp/deploy/lib/
# the CLI in the container finds impd's token with no IMP_TOKEN
RUN mkdir -p /root/.config/impz && ln -s /var/lib/imp/token /root/.config/impz/token

# IMP_STORAGE_LOOP=0: /var/lib/imp must be a host XFS mount. A loop file in
# the container layer would vanish, with every imp, when the container goes.
ENV IMP_DAEMON=/usr/local/bin/impd \
    IMP_KERNEL=/usr/local/share/imp/vmlinux \
    IMP_SYSTEM_DRIVE=/usr/local/share/imp/imp-system.squashfs \
    IMP_DASHBOARD_DIR=/usr/local/share/imp/dashboard \
    IMP_STORAGE_LOOP=0
