# @impz/pulumi

A Pulumi provider for the host-wide state of [impd](https://github.com/zgeoff/impz). It manages
three resources: a `Token`, a `Secret` and a `Grant` of a secret to an imp. The provider is a
TypeScript plugin that runs on Bun, and the package holds its generated TypeScript SDK. The
[Pulumi provider design](../../docs/design/pulumi-provider.md) lists every resource the provider is
built to manage, and says how a release delivers the plugin.

## Install

No release publishes the package or the plugin yet, so a program runs both from a checkout of this
repo. You need the `pulumi` CLI and `bun`.

1. Check out the repo and install its dependencies, which applies the patch that the plugin needs:

   ```sh
   git clone https://github.com/zgeoff/impz
   cd impz && bun install && cd ..
   ```

2. Make the program's folder, and add the Pulumi SDK at the version that the repo pins:

   ```sh
   mkdir relay && cd relay
   bun add @pulumi/pulumi@3.278.0
   ```

3. Link the package's SDK into the folder, from the checkout's path:

   ```sh
   mkdir -p node_modules/@impz
   ln -s ../../../impz/packages/pulumi node_modules/@impz/pulumi
   ```

4. Write a `Pulumi.yaml` that runs the program on Bun and points at the plugin's folder in the
   checkout:

   ```yaml
   name: relay
   runtime: bun
   plugins:
     providers:
       - name: impz
         path: ../impz/packages/pulumi/bin
   ```

The plugin is the launcher `bin/pulumi-resource-impz`, which runs `src/main.ts` with Bun. The
program imports the SDK from `@impz/pulumi`.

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

The provider reads `url` from its config alone, so that a change of it replaces the resources made
through the provider. A token that the config leaves out comes from `IMP_TOKEN`. A program with no
explicit provider sets `url` with `pulumi config set impz:url <url>`.

At configure, the provider refuses an impd that lacks the `secretGenerations` feature, and a token
whose `imps` is not `null`, because a token for some imps sees only some of impd's state.

Pulumi's provider host ignores provider config. A patch of `@pulumi/pulumi` in this repo's
`patches/` folder makes it pass the config to the plugin, so run the plugin from this package.

## Behaviour to know

- `Token.secret` is a Pulumi secret. A `Secret`'s `value` is one too: write it with `pulumi.secret`.
- Rotate a secret by changing its `value`. impd keeps its grants.
- Change a secret's binding to rebind it. impd drops the grants, and the `Grant` and `Token`
  resources that use `relay.ref` add them again in the same `up`.
- A rebind of an oauth secret, or a move between static and oauth, fails in the preview unless
  `value` changes too.
- Point the provider's `url` at another impd to replace every resource made through it: the new impd
  gets the resources, and the old one loses them. A change of `token` alone replaces nothing.
- `pulumi refresh` shows a changed or deleted resource, and a `Grant` whose imp is gone.
- `pulumi destroy` succeeds when a resource is already gone.

## Import

Adopt a resource that already exists by giving it an `import` option with its ID:

| Resource | ID                |
| -------- | ----------------- |
| `Token`  | the token's name  |
| `Secret` | the secret's name |
| `Grant`  | `<imp>/<secret>`  |

```ts
new impz.Grant(
  'worker-relay',
  { imp: 'worker', secret: 'relay-key' },
  { ...opts, import: 'worker/relay-key' },
);
```

impd never returns a secret's value, so the first `up` after an import writes the `value` of the
program. Every later `up` changes only what differs.

## Regenerate the SDK

`bun run gen` writes `schema.json` and `sdk/` from the resource definitions in `src/schema/`. It
needs the `pulumi` CLI.

## More

- Read [tokens](../../docs/guides/tokens.md) and [connectors](../../docs/guides/connectors.md) for
  impd's tokens, secrets and grants.
- Read [the plugin spike](../../docs/design/spikes/pulumi-plugin/results.md) for how the plugin
  runs.
