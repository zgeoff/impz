# @impz/pulumi

A Pulumi provider for the host-wide state of [impd](https://github.com/zgeoff/impz). It manages a
`Token`, `Secret`, `Grant`, `Network`, `NetworkMember`, `Image`, `ImageAlias` and `Template`, and a
data source, `getIdentityJwks`. It manages no imp. The plugin runs on Bun, and the package holds its
generated TypeScript SDK. The [Pulumi provider design](../../docs/design/pulumi-provider.md) gives
each resource's contract and how a release delivers the plugin.

## Install

No release publishes the package or the plugin yet, so run both from a checkout of this repo, with
the `pulumi` CLI and `bun` installed:

```sh
git clone https://github.com/zgeoff/impz && (cd impz && bun install)
mkdir relay && cd relay && bun add @pulumi/pulumi@3.278.0
mkdir -p node_modules/@impz && ln -s ../../../impz/packages/pulumi node_modules/@impz/pulumi
```

Point the program's `Pulumi.yaml` at the plugin in the checkout:

```yaml
name: relay
runtime: bun
plugins:
  providers:
    - name: impz
      path: ../impz/packages/pulumi/bin
```

## Configure

Create an explicit provider with impd's URL and a token, and pass it to each resource:

```ts
import * as impz from '@impz/pulumi';
import * as pulumi from '@pulumi/pulumi';

const host = new impz.Provider('host', {
  url: 'https://impd.example.com',
  token: pulumi.secret(process.env['IMPD_ADMIN_TOKEN'] ?? ''),
});
const opts = { provider: host };

const relay = new impz.Secret(
  'relay',
  {
    name: 'relay-key',
    value: pulumi.secret(process.env['RELAY_VALUE'] ?? ''),
    binding: { preset: 'github' },
  },
  opts,
);
new impz.Grant('worker-relay', { imp: 'worker', secret: relay.ref }, opts);
```

- Set `url` in the provider's config, or with `pulumi config set impz:url <url>`. A token that the
  config leaves out comes from `IMP_TOKEN`.
- The provider refuses an impd without the `secretGenerations` feature, and a token whose `imps`
  isn't `null`, because such a token sees only some of impd's state.
- Change a secret's `value` to rotate it; impd keeps its grants. Change its binding to rebind it;
  each `Grant` and `Token` that uses its `ref` adds the grant again in the same `up`.
- A change of `url` replaces every resource made through the provider.

## Networks, images and templates

A `Grant`, a `NetworkMember` and a `Template` each name an imp that already exists, such as one an
operator keeps for a long time. Create that imp outside Pulumi.

```ts
const net = new impz.Network('backend', { name: 'backend' }, opts);
new impz.NetworkMember('worker', { network: net.name, imp: 'worker' }, opts);

const web = new impz.Image('web', { name: 'web', source: { ref: 'busybox:1.37' } }, opts);
new impz.ImageAlias('stable', { alias: 'stable', image: web.name }, opts);
new impz.Template('toolchain', { name: 'toolchain', imp: 'builder', triggers: ['v1'] }, opts);

const trust = impz.getIdentityJwksOutput({ provider: host }); // trust.document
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

You can't import an `Image` that impd built from a folder, because impd keeps no record of the
build's context. Declare it with its `build` source, and the first `up` builds it again.

## More

- `bun run gen` writes `schema.json` and `sdk/` from `src/schema/`, and needs the `pulumi` CLI.
- Read [tokens](../../docs/guides/tokens.md) and [connectors](../../docs/guides/connectors.md).
