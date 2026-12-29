# Prepare an image for your imps

Add an image from a public registry, build one from a Dockerfile, or make a template from an imp's
disk. Boot a test imp from the image and check the workload before you move the alias. Use a new
image name for each release so you can switch the alias back if the rollout fails.

## Add an image

1. Pick a public image with a Linux manifest for your imp host's architecture. Use a digest when you
   need to pull the same image again. For example, add Ubuntu as `tools-v1`.

   ```sh
   impz images add ubuntu:24.04 --name tools-v1
   ```

   Expect `tools-v1` in `impz images list`. If the pull fails, check that the builder can reach the
   registry and pull the image without credentials. If the image exists only in your local Docker
   store, use its Dockerfile to [build the image](#build-an-image).

2. Boot a test imp from the new image and run a command from its filesystem.

   ```sh
   impz create tools-test --image tools-v1
   impz exec tools-test -- cat /etc/os-release
   ```

   Expect the Ubuntu release information. If you expected an application to start automatically, add
   a [service definition](#services) to the image.

## Build an image

1. Start with the [hello example](../../images/examples/hello/Dockerfile), or use its `FROM` line in
   your own Dockerfile. The published `ghcr.io/zgeoff/imp-base` index includes `linux/amd64` and
   `linux/arm64`. When you change the base, verify the new index digest against the release
   attestation before you pin it in `FROM`. Replace `<digest>` with the hex part of that digest.

   ```sh
   gh attestation verify 'oci://ghcr.io/zgeoff/imp-base@sha256:<digest>' --repo zgeoff/impz
   ```

   Expect a successful verification for `zgeoff/impz`. If verification fails, check the digest
   against the release before using it.

2. Put your application files and [service definition](#services) in the build context. Keep
   credentials and local caches out of the context with `.dockerignore`. If you use a
   Dockerfile-specific ignore file, put your exclusions there because that file takes precedence.

3. From the repo root, build the hello example. For your application, pass the directory containing
   your Dockerfile and files to copy. To build your own copy of the base, use
   `impz images build images/base --name base-v1`.

   ```sh
   impz images build images/examples/hello --name web-v1
   ```

   Expect `web-v1` in `impz images list`. If the build fails, check which Dockerfile step failed and
   read the [build troubleshooting steps](#isolated-builds).

4. Boot the built image and test its workload inside the imp.

   ```sh
   impz create web-test --image web-v1
   impz exec web-test -- curl -fsS http://127.0.0.1:8080/
   ```

   Expect the hello page. If the request fails after the imp boots, check
   `impz services logs web-test hello` for errors from the service. Retry the request if the service
   is still starting.

### Services

For each process you want to start at boot, copy a JSON file into `/etc/imp/services.d/` in the
image. You cannot configure imp startup through the Dockerfile's `ENTRYPOINT` or `CMD` alone. For
example, put the following in `/etc/imp/services.d/web.json` and include BusyBox and the files under
`/srv/web` in the image.

```json
{
  "argv": ["busybox", "httpd", "-f", "-p", "8080", "-h", "/srv/web"]
}
```

Run the process in the foreground so the agent can track it. If the process needs another service,
have the process retry the connection while that service starts. See
[guest startup](../architecture/guests/boot.md#workload-container).

### Isolated builds

If a base image or download is available only on your private network, prepare the required files
locally and copy them from the build context. Use a reachable public registry for external `FROM`
images. You cannot use a Docker tag on the impd host to supply the builder with a base image. If
impd rejects a Dockerfile with a remote `ADD` or a variable image name, copy local files and write
the image reference literally. See [image disks](../architecture/guests/boot.md#image-disks) for the
builder's checks and network policy.

If the build context is too large, exclude files that the build does not need. If the exported
filesystem is too large, keep build-only files out of the final stage.

### Long calls

If you lose the connection during a pull, build, or template copy, check `impz images list` before
retrying. A copy or an image already being published can finish after the client disconnects.

## Build and scan the example coding image

Use an AMD64 imp host for this example. The Dockerfile downloads AMD64 builds of Claude Code and the
GitHub CLI.

1. From the repo root, build a local copy with Docker and scan the image before sharing it. You need
   `jq` to run the scanner, which reads Docker's local image store.

   ```sh
   docker build -t coder images/examples/coder
   images/examples/coder/check-no-secrets.sh coder
   ```

   Expect a line beginning with `check-no-secrets: ok`. The scan checks individual layers, image
   environment, and build history for the supported login files and token patterns. If it finds a
   credential, remove it from the build inputs and rebuild from clean layers. If you delete a login
   in a later layer, the earlier layer still holds a copy. Check separately for other credentials.

2. Build the same source as an imp image and boot a test imp.

   ```sh
   impz images build images/examples/coder --name coder
   impz create coder-test --image coder
   impz exec coder-test -- claude --version
   impz exec coder-test -- gh --version
   ```

   Expect both tools to print their versions. Follow the [connectors guide](./connectors.md) to
   grant credentials to an imp that needs to make authenticated requests.

## Make a template from an imp

1. Prepare a source imp with the software and settings you want each copy to start with. Use an imp
   that participates in backups. For example, boot an imp from the imported Ubuntu image and install
   the compiler.

   ```sh
   impz create tools-source --image tools-v1
   impz exec tools-source -- apt-get update
   impz exec tools-source -- apt-get install -y build-essential
   ```

   Expect the compiler to be installed on `tools-source`. If package downloads fail, check the
   source imp's network access before taking the copy.

2. Remove credentials and machine-specific application state from the source disk. Set up any
   per-imp initialization described under [Identity](#identity) before you make the template.

3. Copy the disk under a new image name.

   ```sh
   impz templates create tools-source compiler-v1
   ```

   Expect `compiler-v1` in `impz templates list`. A sleeping source wakes for the copy. If the name
   belongs to a registry image, a Dockerfile build, or an alias, choose another name. If you reuse
   an existing template name, new imps get the new copy.

4. Boot a test imp and check the installed software.

   ```sh
   impz create compiler-test --image compiler-v1
   impz exec compiler-test -- cc --version
   ```

   Expect the compiler version. If you set `--disk`, give the imp at least as much disk as the
   source had when you copied it. If you use a scoped token, use one with `manage` on the original
   source imp. If that imp is gone, you need host-wide `manage`. See
   [image disks](../architecture/guests/boot.md#image-disks) and
   [storage artifacts](../architecture/storage/artifacts.md) for how impd saves the copy.

### Identity

Remove application tokens, saved logins, random seed files, and application IDs before copying the
disk because any of those files left on the source go into the template. Generate any required
per-machine application state at startup.

For guests that run SSH, verify that two test imps booted from the template have different SSH host
key fingerprints. The guest agent tries to replace populated machine ID files and regenerate SSH
host keys before it starts services. It keeps old host keys if `ssh-keygen` is absent or fails to
generate keys. If the fingerprints match, fix `ssh-keygen` on the source and make a fresh template,
or remove the copied keys and generate unique keys before starting SSH in each imp. When you rotate
keys in a running guest, restart any SSH daemon running outside the supervised `ssh` and `sshd`
services so it loads the new keys.

## Roll out an image with an alias

1. Build, pull, or copy the next version under its own name. Boot a test imp from that name and
   check its workload before moving the alias.

2. If the host [evicts unused images](#evict-images-under-storage-pressure), pin the previous
   version before you move the alias so you can roll back.

   ```sh
   impz images pin web-v1
   ```

   Check the pin in `impz images list`.

3. Move the alias once the workload check passes. For example, switch `web` after building and
   testing `web-v2`.

   ```sh
   impz images alias web web-v2
   impz create web-rollout-test --image web
   ```

   Expect the new imp to use `web-v2`. Existing imps keep their disks. Repeat the switch on each
   host where you use the alias. If the rollout fails, run `impz images alias web web-v1` so new
   imps that use the alias boot from the previous image.

4. When you no longer need the previous version for rollback, run `impz images unpin web-v1`. The
   host can evict that version again when it frees disk space.

### Evict images under storage pressure

Pin each image version you need to keep because impd can remove unused images when eviction is
enabled. If you replace a pinned image under the same name, pin the replacement too.

To enable eviction, set both `IMP_IMAGE_EVICT_HIGH_PERCENT` and `IMP_IMAGE_EVICT_LOW_PERCENT` on the
host. impd then checks the disk about once a minute, and after each image or template you add. Once
the disk is as full as the high mark, whatever filled it, impd removes the images unused for longest
until the disk is down to the low mark.
