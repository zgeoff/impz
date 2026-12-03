# Results: how the impz Pulumi plugin runs and reaches a program

Every quote below comes from [results/run.txt](./results/run.txt), which `run.sh` wrote. Section
numbers refer to its `##` headings.

## Setup

| Item           | Version     |
| -------------- | ----------- |
| pulumi         | v3.276.0    |
| @pulumi/pulumi | 3.279.0     |
| bun            | 1.4.3       |
| node           | v24.22.3    |
| host           | linux amd64 |

The provider in [provider/](./provider/) has one resource, `impz:index:Whoami`. Its create calls
`createImpClient` from `@impz/client`, imported as workspace source, and reads `system.info` from an
impd that `startTestImpd` from `@impz/testing` runs on stand-ins. It stores impd's version, the
client version and the runtime that ran it. The program in [program/](./program/) is a Bun program
that declares the resource as a bare `pulumi.CustomResource`, so it needs no generated SDK.

Each experiment gets its own program folder, file backend and `PULUMI_HOME` in a temporary folder,
with `PULUMI_CONFIG_PASSPHRASE=dummy`. An experiment that says "no node" runs `pulumi` with a `PATH`
of one folder that holds only symlinks to `bun`, `pulumi` and its `pulumi-*` plugins, and `env`,
`bash`, `sh`, `dirname` and `readlink`, so a `node` in `/usr/bin` or beside `bun` stays out of
reach. `run.sh` exits 1 when a command exits with a status the experiment does not expect.

## Does the plugin run on Bun?

Yes. Section 1 runs `pulumi up` with `plugins.providers` pointing at `provider/`, whose
`pulumi-resource-impz` runs `bun main.ts`:

```text
Outputs:
    clientVersion  : "8.7.0"
    impdVersion    : "9.9.9-spike"
    providerRuntime: "bun 1.4.3"
```

`impdVersion` came from the stand-in impd through `@impz/client`, so the client's source, its oRPC
and Zod imports and `@pulumi/pulumi`'s gRPC host all load under Bun with no build step.
`bun build --target node --format esm` also makes a working plugin (section 3,
`providerRuntime: "node v24.22.3"`), so the Node bundle is a fallback that the spike didn't need.

Section 2 declares the resource through an explicit provider with `url: 'http://127.0.0.1:1'`, where
nothing listens. The create still succeeded and returned `impdVersion: "9.9.9-spike"`, which the
plugin read from `IMP_URL`. `@pulumi/pulumi/provider`'s `Provider` interface has no `configure` or
`checkConfig` method, and the host's own `configure` returns without reading the request. A plugin
built on that host can't see provider config, so the design's `url` and `token` config needs another
route. [The design](../../pulumi-provider.md#open-questions) lists it as open.

## Does pluginDownloadURL install the plugin?

Yes, with a tarball served over HTTP. Section 5 builds
`pulumi-resource-impz-v0.0.1-linux-amd64.tar.gz`, which holds the executable `pulumi-resource-impz`
at its root, and serves it from a local file server. On a new `PULUMI_HOME` with no `plugins`
folder, and a `Pulumi.yaml` that has no `plugins.providers`, the program sets
`pluginDownloadURL: 'http://127.0.0.1:8765'` and `version: '0.0.1'` as resource options:

```text
 +  pulumi:pulumi:Stack impz-spike-dev creating (0s) Downloading provider: impz
 +  impz:index:Whoami host created (0.03s)
```

The file server's log shows one `GET /pulumi-resource-impz-v0.0.1-linux-amd64.tar.gz`, and
`pulumi plugin ls` lists `impz resource 0.0.1`. Section 6 does the same with
`pulumi plugin install resource impz 0.0.1 --server http://127.0.0.1:8765`, which fetches the same
file.

The file name is `pulumi-resource-<name>-v<version>-<os>-<arch>.tar.gz`. `<os>` and `<arch>` are
Go's names: `linux`, `darwin`, `windows`, `amd64` and `arm64`.

For GitHub, section 9 runs the install with `--server github://api.github.com/zgeoff/impz` and
`-v=9`:

```text
full plugin download url: https://api.github.com/repos/zgeoff/impz/releases/tags/v0.0.1
```

The request returns 404 because no release exists. The transcript shows Pulumi's error:

```text
404 HTTP error fetching plugin from https://api.github.com/repos/zgeoff/impz/releases/tags/v0.0.1.
```

impz tags its releases `v<version>`, as in `v8.8.0`, so the plugin's version is the imp release's
version, and the release assets are the tarballs named above. A release asset's URL is:

```text
https://github.com/zgeoff/impz/releases/download/v<version>/pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz
```

The spike did not see Pulumi pick an asset from a real release, so it did not check how Pulumi
fetches the asset from that tag's asset list.

## Which build goes in the tarball?

| Build                            | Size        | Needs on the machine | Result                                          |
| -------------------------------- | ----------- | -------------------- | ----------------------------------------------- |
| `bun main.ts` behind a launcher  | source      | the repo and `bun`   | works, only from a checkout                     |
| `bun build --target node` bundle | 2.4 MB      | `node` on `PATH`     | works; exit 127 with no node (sections 3, 5, 7) |
| `bun build --compile` executable | 73 to 93 MB | nothing              | works with no node (sections 4, 8)              |

The compiled executable's tarball is 42 MB for linux amd64: section 8 lists it at 42382802 bytes.
One host builds the executable for linux and darwin, on amd64 and arm64, with `--target` (section
10). The spike built the other targets and ran only linux amd64.

## What does a program on Bun need?

On the machine that runs `pulumi`:

1. The `pulumi` CLI. Version 3.276.0 ships `pulumi-language-bun` next to `pulumi`.
2. `bun` on `PATH`, because the language host runs the program with it.
3. `runtime: bun` in `Pulumi.yaml`.
4. `@pulumi/pulumi` in the program's `node_modules`, from `bun install`.
5. Network access to the `pluginDownloadURL`, on the first `pulumi up` only. Pulumi keeps the plugin
   in `PULUMI_HOME/plugins`.

Sections 4 and 8 show this is the whole list when the plugin is the compiled executable: they run
with no `node` on `PATH`.

## Untested

- A real GitHub release. The spike read the lookup URL only, so it can't show which asset name
  Pulumi picks. Publish a release of a throwaway tag, and run section 5 against it.
- A generated SDK. A program that imports `@impz/pulumi` gets its plugin version and
  `pluginDownloadURL` from the schema, and the spike used resource options in their place.
- Windows. The executable builds for `bun-windows-x64`, and nothing ran it.
- `pulumi import`, previews and updates. The provider has only a create and a delete.
