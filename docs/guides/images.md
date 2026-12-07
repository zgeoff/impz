# Images

Give your imps an image of your own: add one from a registry with `impz image add`, or write a
Dockerfile FROM the published base ([make your own](#make-your-own)) and build it with
`impz image build`. To find why a build was refused or failed, read the sections on limits and
isolation.

An imp boots from any OCI image that impd can add, within the limits below. impd exports the image's
filesystem into a sparse ext4 file once per image ID, and each imp disk is a reflink clone of it
([storage](../architecture/storage/images.md) covers the pipeline). The image needs no imp bits and
no init system: the guest kernel boots `imp-agent` from the read-only imp system drive (`/dev/vdb`),
stays PID 1 there, and runs the image filesystem in an
[inner container](../architecture/guest/agent.md#the-inner-container).

| Image                           | What it is                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `base/` → `imp/base`            | Ubuntu 26.04, Docker engine (dockerd supervised by the agent), git, curl, busybox-static |
| `examples/hello/` → `imp/hello` | the published base + a tiny HTTP service on :8080 (bring-your-own)                       |
| `examples/coder/` → `imp/coder` | the published base + Claude Code and gh, for a coding agent ([guide](coder.md))          |

```sh
impz image build images/examples/hello --name hello   # FROM the published base, by digest
impz image build images/examples/coder --name coder   # the same, with Claude Code and gh
impz image build images/base --name base             # optional: your own imp/base
```

Each release also publishes `images/base` as `ghcr.io/zgeoff/imp-base:X.Y.Z`, linux/amd64 only, with
a provenance attestation. A published tag never moves, but pin it by digest anyway
(`FROM ghcr.io/zgeoff/imp-base:X.Y.Z@sha256:…`): the digest names the exact bytes, and
`gh attestation verify oci://ghcr.io/zgeoff/imp-base:X.Y.Z -R zgeoff/impz` checks where they came
from.

## Add an image

`impz image add <ref> [--name <name>]` makes an image from a public registry reference. impd does it
in a builder imp, as it does a build, and the host's Docker engine never has the image:

1. impd creates a builder imp, as step 2 of an [isolated build](#isolated-builds) does. The governor
   and the disk budget admit it as any imp; a refusal fails the add and never falls back to the
   host.
2. The builder's dockerd pulls the reference for the builder's platform (`linux/amd64` on an x86
   host), under the `public` egress policy. A reference with no tag and no digest means `:latest`,
   and impd writes it out. The builder holds no registry credentials, so a private image does not
   pull. Before any builder boots, impd refuses a registry named `localhost` or by an IP address,
   because such a name reaches the host without a resolver. A registry name that resolves to a
   private address fails in the builder's resolver; one that resolves to the host's public address
   meets the `public` policy's deny list, which `IMP_HOST_ADDRESSES` fills
   ([public](../architecture/network/egress.md#public)).
3. impd streams `docker export` out of the builder into a tar file on the host, with every limit of
   an isolated build's step 5. The image's digest is the platform manifest's digest, which the
   builder reads with `docker manifest inspect` when the ref is an index. When the builder cannot
   read the manifest, impd computes the `imp-build-` digest as a build does.
4. impd destroys the builder, on success, failure or a client that goes.

An add costs a builder boot and a cold pull, about 6 to 10 s for a small image. impd logs each add
as `pull=… image=…`, with the platform and the registry's digest. The first-start `ubuntu` seed is
an add too.

Before the first add or build, impd fetches its builder image (`IMP_BUILD_IMAGE`) from its registry
and gives that fetch 10 minutes. A fetch that fails or runs out of time fails that add or build, and
the next add or build tries again.

An image that only the host's Docker has, such as one from a plain `docker build`, does not add this
way: build it with `impz image build` instead.

## Build an image

`impz image build <directory> --name <name>` packs the directory on the machine that runs the CLI
and uploads it to impd, which builds it with BuildKit in a throwaway builder imp
([isolated builds](#isolated-builds)) and adds the result as the image `<name>`. `--file <path>`
names a Dockerfile inside the context. A later image can start FROM an image you built this way only
on Docker's containerd image store, where the image has a content digest that impd pins (Docker 29.8
builds from that pin, 29.7 does not; see the digest the build uses, below). On the classic store the
image has no registry digest and the build is refused
([#156](https://github.com/zgeoff/impz/issues/156)). The published base, `ghcr.io/zgeoff/imp-base`
by digest as `images/examples/hello` names it, works on both.

- **What goes up.** The CLI sends what `docker buildx build <dir>` would. It reads
  `<Dockerfile>.dockerignore` when there is one, else `.dockerignore`, with Docker's rules. Then
  `.dockerignore` is an ordinary file, and the ignore file can leave itself out. The Dockerfile
  always goes, because docker reads it from the context, so `COPY .` copies it even when the ignore
  file matches it. Symlinks stay links, and files keep their modes.
- **What the CLI prints.** Progress and the build's output go to stderr, so `--json` leaves stdout
  to the image alone. On a terminal, one line shows the upload, then the phase, its time and the
  Dockerfile step, with the step output above it. When stderr is a file or a pipe, as for an agent
  or a log, the CLI prints a plain line at each phase and step and every 30 s while nothing changes,
  and the step output as it comes, in the form of `docker build --progress=plain`:

  ```text
  impz image build: building, 0m00s
  #5 [2/3] RUN make all
  impz image build: building, 0m02s, [2/3] RUN make all
  #5 cc -o widget main.c
  #5 DONE
  ```

  `--quiet` (`-q`) prints neither; an error still prints. `impz image builds` lists the builds impd
  runs now, from any shell: the image name, where the context came from, when the build started, its
  phase, its step and its builder imp. It needs a token with `read` on the whole host.

- **The upload.** The tar goes out as it is made, to
  `POST /images/build-context?name=<name>&dockerfile=<path>`, with its exact length as the
  Content-Length. Neither the CLI nor impd holds it in memory. impd writes it to a temp file under
  `<IMP_DATA_DIR>/uploads` and answers `201` with `{ "id": "...", "expiresAt": "..." }`. It clears
  that directory when it starts.
- **The build.** The client then calls `images.buildStream({ upload: id })`, which builds from the
  upload, deletes it, and yields the build's progress, as the oRPC streams in
  [long calls](#long-calls) do. Only the caller that uploaded the context may build from it, and
  only once. An upload that no build takes within 5 minutes is deleted, with its build slot and disk
  room. When the client goes, impd stops the build on the engine and frees its slot and its disk
  room.
- **Limits.** A context may be up to `IMP_BUILD_CONTEXT_MAX_MIB` (default 1024); a larger one fails
  with `PAYLOAD_TOO_LARGE`. At most 4 builds upload or run at once, uploads and builds together; a
  fifth upload gets `TOO_MANY_REQUESTS` before it sends a byte. impd answers each refused upload
  with its HTTP status and `{ "code": "...", "message": "..." }`, with the code an oRPC call would
  give. The disk budget holds room for the tar, its rewrite, and, as the export streams, twice what
  it has written so far for the staged tar and its ext4 file, in 256 MiB steps; a disk that fills
  stops the export with `DISK_FULL` ([storage](../architecture/storage/disk-space.md#the-budget)).
  Each build's builder imp takes a slot, its memory and its disk like any imp.
- **Who may build.** A token with `manage` scope and no imp patterns, as for `images.build`. Every
  build leaves an audit row.
- **What the build may do.** impd runs one fixed BuildKit build in the builder, `docker build -`
  with the tar on stdin. The client gives only the name and the Dockerfile path, which must stay
  inside the context; it cannot pass build arguments, secrets, SSH agents, `--network` or `--allow`.
  `BUILDKIT_SYNTAX` pins the Dockerfile frontend by digest (`docker/dockerfile:1.28`, as in
  `host/Dockerfile`), so a `# syntax=` line is ignored. `RUN --mount=type=cache` works;
  `RUN --network=host` and `RUN --security=insecure` fail the build. The engine pulls the frontend
  from Docker Hub when it lacks it.
- **Images the build names.** Before the build, impd pulls each image that a `FROM`, a `COPY --from`
  or a `RUN --mount=from=` names, a cold pull in the builder with no credentials. It skips `scratch`
  and the Dockerfile's own stages. impd inspects each image once, for the engine's platform. It
  refuses an image the builder pulled for another platform, and any image the build names whose
  config holds `ONBUILD` triggers, because the frontend runs the triggers of a `COPY --from` or a
  `RUN --mount=from=` image in this build too.
- **The digest the build uses.** The Dockerfile the engine gets names each of those images by the
  registry digest of the image impd inspected: `FROM busybox:1.37` becomes `FROM busybox@sha256:…`,
  so a tag that moves in the registry after the pull does not change the build. impd picks the
  digest under the image's own repository, else another of its registry digests, which holds the
  same content. An image with no registry digest, such as one built here on the classic store, is
  refused:

  ```text
  FROM imp/base: this image exists only on this host and has no registry digest, so impd cannot bind the build to it; build FROM a registry image by tag or digest. Local base images are not supported yet (#156).
  ```

  `FROM --platform=$BUILDPLATFORM` and `$TARGETPLATFORM` become the engine's platform, such as
  `--platform=linux/amd64`. A Dockerfile with `# check=error=true` then fails the frontend's
  `FromPlatformFlagConstDisallowed` check; skip that check, or leave `--platform` out.

- **What impd refuses before the build.** impd reads the Dockerfile as the pinned frontend parses
  it, and refuses with `BAD_REQUEST`:
  - an `ADD` from a URL or a git remote (`http://`, `https://`, `git://`, `ssh://`,
    `user@host:path`), which the engine would fetch from the host's network;
  - a variable (`$`) in `FROM`, in an `ADD` source, in `COPY --from` or in `RUN --mount=from=`,
    except the `$BUILDPLATFORM` or `$TARGETPLATFORM` of a `FROM --platform` flag. impd passes no
    build arguments, so write the image or the source literally;
  - any `ONBUILD`;
  - `FROM --platform` with any value but `$BUILDPLATFORM` or `$TARGETPLATFORM`, written so, and an
    `ARG` of `BUILDPLATFORM`, `BUILDOS`, `BUILDARCH`, `BUILDVARIANT`, `TARGETPLATFORM`, `TARGETOS`,
    `TARGETARCH` or `TARGETVARIANT` in any stage: impd builds for the engine's platform only;
  - an ambiguous form: a quote, the escape character or a character that is not printable ASCII in a
    `FROM` word, an `ADD` source or the flags of `FROM`, `ADD`, `COPY` and `RUN`, since the
    frontend's lexer would read it another way than impd does.

  These checks reject inputs and isolate nothing: the builder's `public` egress policy isolates the
  build ([isolated builds](#isolated-builds)). The engine does not apply `.dockerignore` to an
  uploaded context.

- **The context impd builds.** impd writes the uploaded tar again as plain ustar, with pax records
  only for long names, and builds that copy. The Dockerfile it checks is the one the engine reads,
  and the lowercase `dockerfile` fallback works as in the frontend. impd refuses a context with two
  entries at one name, a hard link, an entry under a symlink or a file, a device or a FIFO, a name
  that is absolute or holds `..`, or a `security.*` or other xattr that is not `user.*`. It drops
  `user.*` xattrs and sub-second mtimes. The engine applies no ignore file to the uploaded tar, so
  the tar holds exactly the files `COPY .` sees.

`--on-host` builds from a directory on the impd host instead, and uploads nothing. The path must be
absolute and must exist where impd runs; `scripts/dev/dev.sh` mounts the repo at its own path for
this. impd packs the directory as the CLI would, `.dockerignore` included, into
`<IMP_DATA_DIR>/uploads`, and refuses a context over `IMP_BUILD_CONTEXT_MAX_MIB` before it sends it.
`images/examples/hello` starts FROM the published base by digest; to stack it on another base, edit
that FROM line. An imp's own disk can be an image too: a [template](./templates.md) copies a set-up
imp into new ones.

## Evict images under storage pressure

impd keeps every image until you set two marks on the space of `IMP_DATA_DIR`: the ZFS dataset, or
the XFS filesystem in its loop file. After each image add, image build or template, impd reads how
full that space is. At `IMP_IMAGE_EVICT_HIGH_PERCENT` or above, it removes images, least recently
used first, until the space it expects to free brings usage under `IMP_IMAGE_EVICT_LOW_PERCENT`. Set
both marks or neither, with the low mark below the high one:

```sh
IMP_IMAGE_EVICT_HIGH_PERCENT=85
IMP_IMAGE_EVICT_LOW_PERCENT=70
```

An eviction never removes these images:

- an image that an imp uses, or that an imp disk or a template still shares blocks with
- the default image of `IMP_DEFAULT_IMAGE`
- a pinned image
- an image that an alias points at
- an image used within the last hour, because an imp create, a restore or a move may be about to use
  it

Pin an image that a config outside impd boots, so that impd keeps it:

```sh
impz image pin tools
impz image unpin tools
```

A pin needs a host-wide `manage` token, or a token with an image ref prefix for an image under its
own names ([adding images](./tokens.md#adding-images)). `impz image ls` shows each pin. An image's
last use is the newest of its build, an imp create, a restore or a move that picks it, and an
eviction that found an imp using it. impd counts what each removal frees from the image's own
blocks, so an image whose blocks a clone or a reflink shares frees nothing and stays. On ZFS, an
image whose dataset holds a snapshot other than its base stays too, because ZFS keeps the dataset
while that snapshot lives. impd logs each removal with the image's size and last use:

```text
INFO impd.image image eviction: removed web-0a1b2c3 (1.5 GiB, last used 2026-09-01T00:00:00.000Z)
```

impd removes an image's files once no name, alias, pin or imp refers to them. When that removal
fails, or impd stops first, impd removes them in the background after the next start.

An add under a name that already exists makes a new image and moves the name to it, so the image ID
that `impz image ls` shows changes on each re-add. The aliases of the name move with it. A pin stays
on the old image, so pin the new one again. The imps made from the old image keep it until they are
gone.

## Aliases

An image alias is a second name for one image. `impz new --image agent` makes an imp from the image
that the alias `agent` points at, so a client that names the alias keeps working when you build a
newer image:

```sh
impz image alias agent agent-3f9c2a1
impz image alias agent agent-77b01de
impz image unalias agent
```

The second command moves the alias. The API's `images.alias` with `create: true` fails with
`CONFLICT`, and moves nothing, when the alias exists. Only imps made afterwards get the newer image:
an imp keeps the image it was made from and reports that image's own name. `impz image ls` shows the
aliases of each image in the ALIASES column. `IMP_DEFAULT_IMAGE` may name an alias.

- An alias points at an image name, never at another alias, and one image may hold several aliases.
- An alias and an image never share a name. `impz image alias` refuses the name of an image, and an
  image add, build or template whose name an alias holds fails. An import in that case falls back to
  the name with a digest suffix.
- `impz image rm` refuses an image that an alias points at and names the alias. Remove the alias
  first.
- Aliases belong to one host. A move or a restore carries none.
- An alias needs a host-wide `manage` token. impd gives a token limited to some imps no alias call.
- A client that places an imp on one of several hosts accepts a host that has the image by name or
  by alias, so the same alias may point at different images on different hosts.

## Isolated builds

Each build runs in its own builder imp, which impd destroys when the build ends. Each build gets an
input guard and isolation, and neither stands in for the other:

1. **The input guard** ([#145](https://github.com/zgeoff/impz/issues/145)): impd reads the
   Dockerfile on the host and refuses what the engine would fetch or run on its own, before any
   builder boots (the list above). It rejects inputs; it isolates nothing.
2. **The isolation:** the build runs in a Firecracker VM under the
   [`public` egress policy](../architecture/network/egress.md#public). A `RUN` step, a pull and the
   frontend's fetch reach the internet only: not the host, impd, other imps, the tailnet, link-local
   or private networks. The firewall does not restrict the builder's own loopback.

A build goes:

1. impd checks the context and the Dockerfile on the host (the guard).
2. It creates a builder imp, `imp-build-<8 letters>`, from the image `imp-builder`
   (`IMP_BUILD_IMAGE`, the published `imp-base` by digest, which impd adds on the first add or
   build), with `IMP_BUILD_MEMORY_MIB` (2048) of memory and `IMP_BUILD_DISK_GIB` (20) of disk. With
   `IMP_BUILD_MAX_MEMORY_MIB` set, the builder
   [boots elastic](../architecture/lifecycle/elastic-memory.md): it starts at `IMP_BUILD_MEMORY_MIB`
   and grows up to `IMP_BUILD_MAX_MEMORY_MIB` on the host's ordinary pages, off any
   [huge page pool](./configuration.md#huge-pages). With the max unset, the builder boots fixed at
   `IMP_BUILD_MEMORY_MIB`. The governor and the disk budget admit it as any imp; a refusal fails the
   build and never falls back to the host. Where nft cannot hold the `public` policy, a build fails
   with `PRECONDITION_FAILED`.
3. It waits for the builder's dockerd (60 s at most), then pulls and pins each image the Dockerfile
   names on the builder's engine. The builder holds no registry credentials, so a private image does
   not pull, and a registry name that resolves to a private address fails in the builder's resolver.
4. The pinned context goes in on the builder's stdin to `docker build`. A failed build returns the
   last 8000 characters of its log, `RUN` output included.
5. impd streams `docker export` of the result out of the builder into the same staged tar every
   `impz image add` uses, and computes the image's digest itself: `imp-build-` and a sha256 over a
   fixed domain string, the config with its length, and the export, so it never equals a Docker
   image ID or a template's. No host engine reads what the build made, and no Docker tag on the host
   changes. An export fails with `BAD_REQUEST` when its stream, or the disk its entries take, is
   over `IMP_BUILD_IMAGE_MAX_MIB` (8192). impd counts the disk of each entry, as `tar` lists it, at
   its full logical size in whole 4 KiB blocks, so a sparse file or many small files cannot pass a
   small archive off as a small image. An export with more entries than `IMP_BUILD_IMAGE_MAX_FILES`
   (1,000,000) also fails. The directories `tar` makes for a member's missing parents count as
   entries and blocks too. impd ends the export at once when a limit trips or `tar` fails, and after
   120 s in which the builder sends nothing, so a builder that holds its export open still goes.
   impd leaves no image and no files from the build when the client goes before impd starts writing
   the image's file, or when impd cannot commit the image, such as when a template took the name
   meanwhile. Once the write starts, it runs to its end, and impd adds the image.
6. impd destroys the builder, on success, failure or a client that goes. impd destroys a builder it
   finds at start, which a stop cut short. When impd cannot remove a builder, the build still
   succeeds, with its image written: impd logs an `ERROR`, tries again every 30 s until the builder
   is gone, and `impz ls --builders` shows it meanwhile.

A builder is impd's while it builds: impd refuses every stream, exec, wake and change to it except
`impz rm`, with `PRECONDITION_FAILED`, the idle loop and the governor never sleep it, and backups
leave it out. `impz ls` hides builders; `impz ls --builders` shows them, marked `image builder`, and
`imps.get` shows `kind: builder`.

A build costs about 1.5 s for the builder and its dockerd beyond the build itself, and the pulls,
which start cold in every builder (about 7.5 s for `busybox` and the frontend on a home link). impd
logs each build's phases as `pins=… build=… image=…`.

From a program, call the same build with the SDK's
`client.createImage(name, context, { dockerfile, size, signal, onProgress, onLog })`. `context` is a
tar as a `Blob`, bytes or a `ReadableStream`. Give a stream's `size` so impd holds only that much
disk; without it, impd holds the whole limit. The call uploads the context, follows
`images.buildStream`, and calls `onProgress` with each progress event and `onLog` with each line of
the build's output. It throws an `ORPCError` as a contract call would, and a `MissingFeatureError`,
before it uploads, for an impd without `buildContextUpload` among its features. A build can outlast
a client's wait: read [Long calls](#long-calls) next.

## Long calls

A pull, an unpack, a build or a template copy can take longer than a client's fetch waits for a
byte: Bun's fetch gives up after 360 s, Node's (undici) after 300 s. Each of these oRPC calls has a
streaming version:

| Procedure            | Same input as                   | Phases, in order                        |
| -------------------- | ------------------------------- | --------------------------------------- |
| `images.addStream`   | `images.add`                    | `pull`, `unpack`; `copy` for a template |
| `images.buildStream` | `images.build`, or `{ upload }` | `pack` from a directory, then `build`   |

Each yields a progress event (`{ type: "progress", phase, elapsedMs }`) as it starts, at each new
phase and step and every 15 s, then `{ type: "image", image }`. `images.buildStream` with
`logs: true` yields a `log` event for each line of the build's output too. An older client reads
every event but `image` as progress, so leave `logs` out for it. A failure throws its `ORPCError`
through the iterator. oRPC also sends a keepalive comment every 5 s. impd writes the audit row as
the work ends, with its outcome, and audits a refused call at once, as it does any refused call.

`system.info` lists `imageOpStream` among the features of an impd that has them, and `imageBuilds`
for one that sends steps and log events and answers `images.builds`. `impz image add`,
`impz image build --on-host` and `impz template create` use them when impd does, and show the phase
and its time on a terminal; with an older impd they call `images.add` or `images.build`, which
answer only at the end. The SDK waits up to 6 hours for either answer, with Bun's limit on a silent
answer lifted. The dashboard calls `images.add`.

When the client goes, impd stops what it can:

- a build stops and frees its disk room;
- an add stops its pull, but once impd starts writing the ext4 file, the write runs to its end and
  impd adds the image;
- a template copy runs to its end, as it does for `images.add`
  ([templates](./templates.md#making-a-template)).

## What the guest takes from the image

- **The filesystem.** Everything in the image, as it is, except `/run`, which is a fresh tmpfs. At
  boot, the agent rewrites `/etc/resolv.conf`, `/etc/hostname` and an empty `/etc/hosts`.
- **File capabilities and `user.*` attributes.** Of a file's extended attributes, the image keeps
  `security.capability` (what `setcap` writes, such as `cap_net_bind_service+ep` on a server that
  binds a port below 1024 without root), `gnu.translator` and `user.*`. Every other one is dropped.
  impd writes the image with `mke2fs -d`, which needs no privilege
  ([host contract](../architecture/host.md#privileges)) and reads only the first two from the tar,
  so impd sets each `user.*` attribute from the tar's headers once the file system exists. An image
  added by impd 0.25.1 or older lost its file capabilities, and impd keeps that rootfs for the same
  image ID: run `impz image rm <name>`, then add or build it again.
- **Links and long names.** A hard link keeps the owner and mode of the file it points at. An image
  with a symlink whose target is a multiple of 1024 bytes long fails to add or build, because
  `mke2fs` 1.47.2 writes past its buffer on one.
- **`Env`, `WorkingDir`, `User`** from the OCI config. impd writes them to `/etc/imp/image.json`, in
  place of any file the image has there. `/etc` and `/etc/imp` must be directories: an image with a
  symlink or a file at either fails to add or build.

  ```json
  { "env": ["PATH=/root/.local/bin:..."], "workdir": "", "user": "" }
  ```

  The agent merges `env` over `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  `HOME=/root` and `TERM=xterm-256color`, and uses the result as the default for every exec and
  every service. `workdir` is the default exec cwd. `user` is the default exec and service user.

- **Not used.** The guest ignores `Entrypoint`, `Cmd`, `ExposedPorts`, `Volumes` and `Healthcheck`.
  An imp is a machine, not a container: put long-running processes in `services.d`.

## Services

The agent starts every file in `/etc/imp/services.d/<name>.json` at boot and restarts each service
when it exits. An image ships its services as these files; `impz service` adds, restarts and removes
them on a running imp, and `impz logs` prints their logs ([services](./services.md)).

```json
{
  "argv": ["busybox", "httpd", "-f", "-p", "8080", "-h", "/srv/hello"],
  "env": ["GREETING=hello"],
  "cwd": "/srv",
  "user": "www-data",
  "restart": "always"
}
```

| Field     | Default        | Meaning                                                |
| --------- | -------------- | ------------------------------------------------------ |
| `argv`    | required       | `argv[0]` is looked up in the `PATH` of the merged env |
| `env`     | `[]`           | `KEY=VALUE`, merged over the image env key by key      |
| `cwd`     | `/`            | working directory                                      |
| `user`    | the image user | `name`, `uid`, `name:group` or `uid:gid`               |
| `restart` | `always`       | `always`, `on-failure` or `never`                      |

- The file name, less `.json`, is the service's name, used by `impz service` and for the log file. A
  `name` field in the file is ignored. Use `^[a-z0-9][a-z0-9-]{0,62}$`: the agent starts a file with
  another name, but `impz service` cannot name it.
- Output (stdout and stderr) goes to `/var/log/imp/<name>.log`. stdin is `/dev/null`. The agent
  checks the log every 60 s and at each start; past 10 MiB it moves to `<name>.log.1`, replacing the
  previous one. A log can grow by up to 60 s of output past the cap between checks.
- Restarts back off from 1 s, doubling to 60 s. A run of 30 s or more resets the backoff.
- Run the service in the foreground. A process that forks into the background looks like an exit.
- There is no ordering between services and no readiness check. Make a service that needs another
  one retry on its own, or wrap it in a script that waits.
- The agent logs a bad file on the console and skips it; the rest still start.
- A service file you add with `impz exec` lives on the disk, so it survives sleeps, checkpoints,
  restores and forks. It starts at the next boot, or at `impz service restart`
  ([services](./services.md)).

## Docker in the guest (`imp/base`)

- `services.d/docker.json` runs `/usr/bin/dockerd` directly. The agent mounts a fresh tmpfs on
  `/run` every boot, so no stale pid file or socket from the last boot is left to clear. dockerd
  starts its own containerd; there is no separate containerd service.
- `/etc/docker/daemon.json` sets the `cgroupfs` cgroup driver (there is no systemd; the agent mounts
  cgroup v2 at `/sys/fs/cgroup`) and the `local` log driver (compressed, rotated).
- iptables is the Ubuntu default nf_tables variant. The imp guest kernel (`kernel/`) has nftables
  and the raw table that Docker 28+ needs. The Firecracker CI kernel does not, and dockerd fails on
  it.
- Storage is the containerd image store on overlayfs, inside the imp disk.
- To leave Docker out of an image FROM the published base, delete the service:
  `RUN rm /etc/imp/services.d/docker.json`.

## Make your own

Any image boots. Start FROM the published base to get Docker and the usual tools, including a static
`busybox` with its `httpd` applet. Copy its FROM line from `images/examples/hello/Dockerfile`, which
names it by digest. `FROM imp/base`, a base you built yourself, builds on the containerd image
store, where impd pins it by its content digest, and the classic store refuses it
([#156](https://github.com/zgeoff/impz/issues/156)):

```dockerfile
FROM ghcr.io/zgeoff/imp-base:<tag>@sha256:<digest>
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
COPY app/ /srv/app/
COPY app.json /etc/imp/services.d/app.json
ENV APP_ENV=production
```

`examples/hello/` is the smallest real case: busybox `httpd` on :8080 as a service. Inside the
guest, `curl localhost:8080` answers. The acceptance test uses it for the bring-your-own path and as
the target of the [wake proxy](../architecture/network/ingress.md#the-wake-proxy)
(`http://<label>.imp.localhost:7080`, where the label is the imp's name).

Notes for images that are not FROM the published base:

- Use a glibc or musl userland with `/bin/sh`; the agent itself is static and needs nothing.
- Nothing in the image runs at boot except `services.d`. There is no systemd, no cron, no sshd.
