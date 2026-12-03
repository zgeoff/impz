# @impz/pulumi

A Pulumi provider for the host-wide state of [impd](https://github.com/zgeoff/impz). It manages a
`Token`, a `Secret` and a `Grant` of a secret to an imp. The plugin runs on Bun, and the package
holds its generated TypeScript SDK. The
[Pulumi provider design](../../docs/design/pulumi-provider.md) lists every resource the provider is
built to manage, and how a release delivers the plugin.

## Install

No release publishes the package or the plugin yet, so run both from a checkout of this repo, with
the `pulumi` CLI and `bun` installed:

```sh
git clone https://github.com/zgeoff/impz && (cd impz && bun install)
mkdir relay && cd relay && bun add @pulumi/pulumi@3.278.0
mkdir -p node_modules/@impz && ln -s ../../../impz/packages/pulumi node_modules/@impz/pulumi
```

`bun install` applies the repo's patch of `@pulumi/pulumi`, which makes the provider host pass
provider config to the plugin. Point the program's `Pulumi.yaml` at the plugin in the checkout:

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
- A change of `url` replaces every resource made through the provider. A change of `token` alone
  replaces nothing.

## Import

Give a resource an `import` option with its ID: the name for a `Token` or a `Secret`, and
`<imp>/<secret>` for a `Grant`.

```ts
new impz.Grant(
  'worker-relay',
  { imp: 'worker', secret: 'relay-key' },
  { ...opts, import: 'worker/relay-key' },
);
```

impd never returns a secret's value, so the first `up` after an import writes the program's `value`.
Every later `up` changes only what differs.

## Regenerate the SDK

`bun run gen` writes `schema.json` and `sdk/` from `src/schema/`. It needs the `pulumi` CLI.

## More

- Read [tokens](../../docs/guides/tokens.md) and [connectors](../../docs/guides/connectors.md) for
  impd's tokens, secrets and grants.
- Read [the plugin spike](../../docs/design/spikes/pulumi-plugin/results.md) for how the plugin
  runs.
