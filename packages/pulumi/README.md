<div align="center">
  <h1>@impz/pulumi</h1>

  <p>
    <a href="https://www.npmjs.com/package/@impz/pulumi"><img src="https://img.shields.io/npm/v/@impz/pulumi" alt="npm version"></a>
    <a href="https://github.com/zgeoff/impz/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>

  <p>
    <a href="https://github.com/zgeoff/impz/blob/main/docs/design/pulumi-provider.md">Design</a>
  </p>
</div>

**pulumi** lets you declare an impd host's tokens, secrets, networks, images and templates in a
Pulumi program, and keep them in step.

It is a Pulumi provider for the host-wide state of [impd](https://github.com/zgeoff/impz), and
manages a `Token`, `Secret`, `Grant`, `Network`, `NetworkMember`, `Image`, `ImageAlias` and
`Template`, and a data source, `getIdentityJwks`. It manages no imp. The plugin runs on Bun, and the
SDK is JavaScript with `.d.ts` files. The
[Pulumi provider design](../../docs/design/pulumi-provider.md) gives each resource's contract and
how a release delivers the plugin.

## Install

You need the `pulumi` CLI and `bun`. In a Bun program, add the package at the version of the impd
release you run against:

```sh
bun add @impz/pulumi@<version> @pulumi/pulumi@3.278.0
```

Set `runtime: bun` in `Pulumi.yaml`. Pulumi downloads the plugin from the GitHub release tagged
`v<version>` the first time the program runs, so the program needs no `plugins` entry or local path.
To install the plugin ahead of time, for example on a CI machine:

```sh
pulumi plugin install resource impz <version> --server github://api.github.com/zgeoff/impz
```

Each release attaches `pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz` for linux and darwin on
amd64 and arm64. The executable inside needs no Bun on the machine. On NixOS, build it from imp's
flake, as [the NixOS guide](../../docs/guides/nixos.md#the-pulumi-plugin) shows.

## Usage

Create an explicit provider with impd's URL and a token, and pass it to each resource:

```ts
import {
  Grant,
  Image,
  ImageAlias,
  Network,
  NetworkMember,
  Provider,
  Secret,
  Template,
  getIdentityJwksOutput,
} from '@impz/pulumi';
import { secret } from '@pulumi/pulumi';

const host = new Provider('host', {
  url: 'https://impd.example.com',
  token: secret(process.env['IMPD_ADMIN_TOKEN'] ?? ''),
});
const opts = { provider: host };

const relay = new Secret(
  'relay',
  {
    name: 'relay-key',
    value: secret(process.env['RELAY_VALUE'] ?? ''),
    binding: { preset: 'github' },
  },
  opts,
);
const grant = new Grant('worker-relay', { imp: 'worker', secret: relay.ref }, opts);
```

- Set `url` in the provider's config, or with `pulumi config set impz:url <url>`. A token that the
  config leaves out comes from `IMP_TOKEN`.
- The provider refuses an impd without the `secretGenerations` feature, and a token whose `imps`
  isn't `null`, because such a token sees only some of impd's state.
- Change a secret's `value` to rotate it; impd keeps its grants. Change its binding to rebind it;
  each `Grant` and `Token` that uses its `ref` adds the grant again in the same `up`.
- A `Grant` of a `github-app` secret needs a `scope`, such as
  `{ kind: 'github-app', repositories: ['widgets'] }`, or `repositories: 'all'`. A change of the
  scope updates the grant. The provider refuses a `scope`, and a secret's `permissions`, on an impd
  without the `grantScopes` feature.
- A change of `url` replaces every resource made through the provider.

## Networks, images and templates

A `Grant`, a `NetworkMember` and a `Template` each name an imp that already exists, such as one an
operator keeps for a long time. Create that imp outside Pulumi.

```ts
const net = new Network('backend', { name: 'backend' }, opts);
const member = new NetworkMember('worker', { network: net.name, imp: 'worker' }, opts);

const web = new Image('web', { name: 'web', source: { ref: 'busybox:1.37' } }, opts);
const alias = new ImageAlias('stable', { alias: 'stable', image: web.name }, opts);
const template = new Template(
  'toolchain',
  { name: 'toolchain', imp: 'builder', triggers: ['v1'] },
  opts,
);

const trust = getIdentityJwksOutput({ provider: host }); // trust.document
```

- To build an image from a folder, set `source` to `{ build: { context: '/srv/web' } }`, with an
  absolute path. Each `up` uploads the folder again only when a file or the Dockerfile changes.
- A change of `source` adds or builds the image again under the same name, and its aliases and imps
  keep it.
- An `ImageAlias` create fails when the alias exists. impd refuses to delete an image that an imp or
  an alias uses. A change of a template's `imp` or `triggers` takes a fresh copy of the imp's disk.

## Import

Give a resource an `import` option with its ID: its name, or `<imp>/<secret>` for a `Grant` and
`<network>/<imp>` for a `NetworkMember`, such as `{ ...opts, import: 'worker/relay-key' }`. impd
never returns a secret's value, so the first `up` after an import writes the program's `value`.

You can't import an `Image` that impd built from a folder, because impd keeps no record of its
context. Declare it with its `build` source, and the first `up` builds it again.

## Documentation

- `bun run gen` writes `schema.json` and `sdk/` from `src/schema/`, and needs the `pulumi` CLI.
- Read [tokens](../../docs/guides/tokens.md) and [connectors](../../docs/guides/connectors.md).
