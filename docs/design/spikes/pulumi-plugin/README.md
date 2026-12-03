# Spike: how the impz Pulumi plugin runs and reaches a program

This spike builds a throwaway Pulumi provider with one resource and runs it under Bun, as a Node
bundle and as a compiled executable. It decides the plugin's runtime, how a release publishes it,
and what a Bun program needs on the machine that runs `pulumi`.

## Question

Does a provider plugin on `@pulumi/pulumi`'s provider host run under Bun, with `@impz/client`
imported as source? Does `pluginDownloadURL` install the plugin for `pulumi up` on a machine that
has never seen it? What does a program on Bun need on that machine?

## Answer

- The plugin runs under Bun as it is. A `#!/usr/bin/env bash` launcher that runs `bun main.ts`
  served a `pulumi up` that called a stand-in impd through `@impz/client`'s source.
- A tarball installs it. On a new `PULUMI_HOME`, `pulumi up` read `pluginDownloadURL`, downloaded
  `pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz`, unpacked it and ran the plugin. For GitHub,
  `github://api.github.com/zgeoff/impz` makes Pulumi read the release tagged `v<version>`.
- `bun build --compile` makes a single executable of 73 to 93 MB that needs no runtime. A Node
  bundle is 2.4 MB, but fails with exit status 127 on a machine with no `node`.
- A Bun program needs `pulumi`, which ships `pulumi-language-bun`, `bun` on `PATH`, `runtime: bun`
  in `Pulumi.yaml` and `@pulumi/pulumi`. It needs no `node` when the plugin is the executable.
- The provider host reads no provider config: a provider resource's `url` and `token` never reach
  the plugin, so the plugin has to read them from its environment.

The spike recommends that the release attach one compiled executable per os and arch.

## Run it

```sh
(cd provider && bun install)
(set -o pipefail; ./run.sh | tee results/run.txt)
```

`run.sh` exits 1 when a command exits with a status its experiment does not expect, or when its file
server cannot bind port 8765 (set `SPIKE_PORT` for another). The `set -o pipefail` makes the exit
status survive `tee`. Expect: about 240 lines on stdout. Each `pulumi up` section ends with
`+ 2 created`, except the Node bundle without `node`, which fails with `exit status 127` from the
plugin, and the config check, which reports `+ 2 created` and `- 1 deleted`. The run uses a file
backend in a temporary folder and a stand-in impd, so it touches no Pulumi backend and no real impd.
It makes one read-only request to `api.github.com` in section 9. [results.md](./results.md#setup)
lists the versions.

## Results

- [results.md](./results.md): each answer with the output that shows it.
- [results/run.txt](./results/run.txt): the output of `run.sh`.
- [The Pulumi provider design](../../pulumi-provider.md): the design that these answers shape.

## Untested

The run never used a real GitHub release, a generated SDK, `pulumi import` or Windows.
[results.md](./results.md#untested) lists what each would settle.
