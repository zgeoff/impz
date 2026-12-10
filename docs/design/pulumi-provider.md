# Pulumi provider

- **Status:** agreed
- **Decision records:** [0003](../decisions/0003-pulumi-provider-in-typescript.md)

An operator sets up impd's host-wide state by hand, with `impz token`, `impz secret`, `impz grant`,
`impz net`, `impz image` and `impz template`, often over SSH into the host. The Pulumi provider
`impz` turns each of these into a Pulumi resource, so a Pulumi program declares impd's state next to
the workloads that use it, and an apply sets it, rotates it and finds drift. The provider is a
native Pulumi provider written in TypeScript. This doc is for whoever builds or changes the
provider. An operator who uses it starts at the [package README](../../packages/pulumi/README.md).

The provider manages eight resources (Token, Secret, Grant, Network, NetworkMember, Image,
ImageAlias and Template) and one data source, `getIdentityJwks`.

A [rebind](../guides/connectors.md#rotate-or-rebind) of a secret deletes its grants and leaves each
token's `grantable` entry for the secret at the secret's old generation, the version that impd
stamps on a secret at each rebind. Pulumi has to see that, so impd's API returns each secret's
generation and takes the inputs `generation`, `generations`, `create` and a `null` `filter`
([impd's API changes](#impds-api-changes)).

## Shape

```mermaid
flowchart LR
  program[Pulumi program] -->|"@impz/pulumi SDK"| engine[Pulumi engine]
  engine -->|gRPC| plugin[pulumi-resource-impz]
  plugin -->|"@impz/client, HTTPS"| impd
  impd --> store[(impd database)]
```

## Contracts

A program configures the provider with impd's URL and a token, then declares resources.

```ts
import * as impz from '@impz/pulumi';

const host = new impz.Provider('host', {
  url: 'https://dash.impz.example.net',
  token: config.requireSecret('impdToken'),
});

const workerKey = new impz.Secret(
  'tracker-worker',
  {
    name: 'tracker-worker',
    value: trackerWorkerKey,
    binding: { preset: 'github' },
  },
  { provider: host },
);

const dispatcher = new impz.Token(
  'dispatcher',
  {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [workerKey.ref, 'model-gateway'],
  },
  { provider: host },
);
// dispatcher.secret → Output<string | undefined>, marked secret

const trust = impz.getIdentityJwksOutput({ provider: host });
// trust.document → { issuer: 'examplehost', keys: [{ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid: 'k1', x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0' }], retire: [] }
```

### impd's API changes

impd stores a generation for each secret, and for each secret in a token's `grantable` list, the
generation it had when the token last set the list. A rebind gives the secret a new generation. A
rotation of its value keeps it. impd reports the feature `secretGenerations` once it serves these
changes.

```ts
// @impz/api's SecretSchema
const SecretSchema = z.object({
  // …existing fields
  generation: z.string(),
});

// @impz/api's TokenSchema
const TokenSchema = z.object({
  // …existing fields
  staleGrantable: z.array(SecretNameSchema).readonly(), // names in grantable whose stored generation differs from the secret's, or whose secret is gone
});

// grants.add input
type GrantAdd = {
  // …existing fields
  filter?: GrantFilter | null; // null clears the filter; absent keeps it, as now
  generation?: string; // refuses with CONFLICT when the secret's generation differs
};

// tokens.update input
type TokenUpdate = {
  // …existing fields
  generations?: Record<string, string>; // per secret name; refuses with CONFLICT when one differs
};

// images.alias input
type ImageAlias = {
  // …existing fields
  create?: boolean; // true refuses with CONFLICT when the alias exists, in the same transaction
};
```

### Resources

Every input accepts a Pulumi `Input<T>`. Each Pulumi ID is the resource's name in impd, except for
Grant and NetworkMember, whose ID joins two names with `/`. A name in impd never holds a `/`.

```ts
// provider config
interface ProviderArgs {
  url: string; // config only, so a change of it replaces the resources
  token: Secret<string>; // falls back to IMP_TOKEN
}

// a secret that a Token or a Grant points at: a Secret resource's `ref`, or the name of a secret that Pulumi doesn't manage
type SecretRef = string | { name: string; generation: string };

interface TokenArgs {
  name: string;
  scope: 'read' | 'exec' | 'manage';
  imps?: string[]; // absent means every imp
  grantable?: SecretRef[];
  imageRefPrefix?: string;
  sshKeys?: string[]; // full public keys
}
interface TokenOutputs extends TokenArgs {
  secret?: Secret<string>; // set on create, and kept from state on every read; absent on a token that `pulumi import` adopted
  sshKeyFingerprints: string[]; // impd's fingerprint of each key
}

// a secret's binding takes the members of @impz/api's `SecretBinding` that name no preset or `custom` as the kind
// StaticBinding, OAuthBinding and PresetBinding are those members, and GithubAppBinding is written out here
// a github-app secret's `value` is the App's private key, a PEM
interface GithubAppBinding {
  kind: 'github-app';
  // `permissions` left out: every permission the App has. A change of it is a rebind, as a change of hosts is
  githubApp: {
    clientId: string;
    installationId: string;
    permissions?: Record<string, 'read' | 'write' | 'admin'>;
  };
}

interface SecretArgs {
  name: string;
  value: Secret<string>;
  binding: StaticBinding | OAuthBinding | GithubAppBinding | PresetBinding;
}
interface SecretOutputs extends SecretArgs {
  ref: { name: string; generation: string };
  status?: 'ready' | 'pending' | 'needs_login' | 'failed'; // oauth and github-app secrets only; only oauth reaches `needs_login`, only github-app `failed`
}

interface GrantArgs {
  imp: string; // an imp that Pulumi doesn't manage
  secret: SecretRef;
  filter?: GrantFilter; // @impz/api's GrantFilter
}
// ID: `<imp>/<secret name>`

interface NetworkArgs {
  name: string;
}

interface NetworkMemberArgs {
  network: string;
  imp: string;
}
// ID: `<network>/<imp>`

interface ImageArgs {
  name: string;
  source:
    | { ref: string } // an OCI ref; pin it by digest
    | { build: { context: string; dockerfile?: string } }; // a local folder, uploaded as a tar
  pinned?: boolean;
}
interface ImageOutputs extends ImageArgs {
  digest: string;
  contextDigest?: string; // sha256 over each entry's path, type, mode, and content or link target, in path order
}

interface ImageAliasArgs {
  alias: string;
  image: string;
}

interface TemplateArgs {
  name: string;
  imp: string; // the imp whose disk the template copies
  triggers?: string[]; // a change takes a fresh copy of the imp's disk
}
interface TemplateOutputs extends TemplateArgs {
  digest: string;
}

// identity.jwks
function getIdentityJwks(): Promise<{ document: IdentityTrustDocument }>; // @impz/api's IdentityTrustDocument
```

Each resource calls these procedures, and only these.

| Resource      | Create                                  | Update                                  | Delete            | Read             |
| ------------- | --------------------------------------- | --------------------------------------- | ----------------- | ---------------- |
| Token         | `tokens.create`, with `sshKeys`         | `tokens.update`, `addKey`, `removeKey`  | `tokens.delete`   | `tokens.list`    |
| Secret        | `secrets.add`                           | `secrets.add` with `replace`            | `secrets.delete`  | `secrets.list`   |
| Grant         | `grants.add`                            | `grants.add`                            | `grants.delete`   | `grants.details` |
| Network       | `networks.create`                       | none                                    | `networks.delete` | `networks.list`  |
| NetworkMember | `networks.join`                         | none                                    | `networks.leave`  | `networks.list`  |
| Image         | `images.addStream`, or a build          | `images.addStream`, or a build          | `images.delete`   | `images.list`    |
| ImageAlias    | `images.alias` with `create: true`      | `images.alias`                          | `images.unalias`  | `images.list`    |
| Template      | `images.addStream` with `{ imp, name }` | `images.addStream` with `{ imp, name }` | `images.delete`   | `images.list`    |

A build is the `createImage` method of `@impz/client`'s `createImpClient`, which uploads the context
and reads `images.buildStream`. After an Image's create or update, the provider calls `pin` or
`unpin` to match the Image's `pinned`.

## Constraints

### Every resource

- `configure`, `check`, `diff`, `create`, `read`, `update` and `delete` are the methods that Pulumi
  calls on a provider.
- The provider calls impd only through `@impz/client`.
- The provider ships at the same imp release as impd.
- The provider reads its `url` and `token` from the provider resource's config, and falls back to
  `IMP_TOKEN` for a token the config leaves out. The `url` has no fallback, because the engine sees
  a change of url, which replaces every resource, only when the config holds it. The plugin runs on
  a patched copy of `@pulumi/pulumi`'s provider host. The patch passes the config to the provider's
  `configure`, and the stock host ignores it.
- At configure, the provider refuses an impd that lacks the feature `secretGenerations`.
- At configure, the provider refuses a token whose `imps` isn't `null`, because a token for some
  imps sees only some of impd's state.
- A change of an input that is part of the ID replaces the resource, deleting the old one first,
  because the new one takes the same name in impd. These inputs are each resource's `name`, a
  Grant's `imp` and secret name, a NetworkMember's `network` and `imp`, and an ImageAlias's `alias`.
- A change of a Token's `scope` or `imps` replaces the token the same way, because `tokens.update`
  changes neither. Each holder of the old `secret` fails until it gets the new one.
- Token `secret`, Secret `value` and the provider's `token` are Pulumi secrets in every input,
  output and state file.
- The provider never writes impd's token, a token's secret or a secret's value to a log, a
  diagnostic or an error.
- When `read` gets `NOT_FOUND` for the resource or for its imp, it reports the resource as gone.
- When `delete` gets `NOT_FOUND` for the resource or for its imp, it succeeds.
- When impd refuses any other call, the provider fails the operation with the procedure and impd's
  error code, never impd's text, which can echo the request, and never retries it.
- During a preview, the provider calls no procedure that writes.
- `check` passes an unknown input through unchanged, and `diff` reports an update for it.
- A Secret's preview of a rebind returns `ref.generation` as an unknown value, which Pulumi fills in
  at apply, so each Grant and Token that holds the `ref` shows an update in the plan.

### Plugin and delivery

The [spike](./spikes/pulumi-plugin/results.md) tried the first two rules below. It did not try the
`pluginDownloadURL` route in the third: its program passed `pluginDownloadURL` and `version` as
resource options, to a local file server. Test that route against a generated SDK and a real
release.

- The plugin runs on Bun, and imports `@impz/client` as source.
- The release attaches the plugin as one executable per os and arch, built with
  `bun build --compile` and named `pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz`. The
  executable sits at the tarball's root, and needs no runtime on the machine.
- The package's schema sets `pluginDownloadURL` to `github://api.github.com/zgeoff/impz`, so Pulumi
  reads the release tagged `v<version>`, and a program needs no `plugins.providers` entry.
- The package ships the SDK as JavaScript with `.d.ts` files, and no `.ts` source. A consumer's
  compiler checks a shipped `.ts` file under the consumer's own flags, such as `noImplicitOverride`,
  and the generated source fails them.
- A Bun program needs the `pulumi` CLI, `bun` on `PATH`, `runtime: bun` in `Pulumi.yaml` and
  `@pulumi/pulumi`. The [package README](../../packages/pulumi/README.md) lists no other
  requirement.

### Import

- A resource that `pulumi import` adopts takes its inputs from `read`. An input that impd never
  returns is absent in state, and the first `up` after the import sends the program's value.
- A Secret's `value` is absent after an import. `check` accepts a missing `value` only in the state
  that `read` returned, and the first `up` sends the program's `value` with `replace: true`.
- A Token's `sshKeys` are absent after an import, and `sshKeyFingerprints` holds impd's
  fingerprints. The first `up` compares the program's keys by fingerprint, and adds or removes only
  the keys that differ.
- An Image whose `source` is a build doesn't support import, because impd keeps no record of the
  build's context. The provider refuses the import.

### Token

- `tokens.create` takes `sshKeys`, so a create leaves no token behind when a key is refused.
- The provider sends `tokens.update` with the program's names when a `grantable` entry's generation
  changes, or when `staleGrantable` names a secret on read. impd records each secret's current
  generation, and refuses the update when one of the names has no secret.
- The update sends `generations`, the `ref` generations that the program holds, and impd refuses it
  when another writer rebound a secret since the plan.
- Dropping a name from `grantable` deletes that secret's grants on every imp the token covers, and a
  refresh then finds each Grant resource that held one gone.
- The provider compares `imps`, `grantable` and `sshKeys` as sets. It treats an absent `grantable`
  as an empty one, and an absent `imps` as impd's `null`.

### Secret

- impd never returns a secret's value, so the provider compares `value` only with the value in
  Pulumi's state, and a refresh never reports a changed value.
- A change of `value`, or of the binding's `env` alone, calls `secrets.add` with `replace: true`.
  impd keeps the generation and the grants.
- A change of the binding's kind, rules or oauth settings, or of a github-app binding's `clientId`,
  `installationId` or `permissions`, is a rebind. It calls `secrets.add` with `value`,
  `replace: true` and `rebind: true`. impd keeps the secret's name, deletes its grants and gives it
  a new generation, so `ref` changes, and every Grant and Token that holds the `ref` updates in the
  same apply.
- When a rebind changes the binding's kind or the secret is oauth, `check` fails it unless `value`
  changes too. A value works only with the binding it was stored for, and impd keeps rotating an
  oauth secret's refresh token, so the program's earlier value may no longer work.
- A github-app rebind that keeps the kind passes `check` with the same `value`, because the App's
  key stays the same.
- The provider expands a preset with `SECRET_PRESETS` from `@impz/api` before it compares a binding
  with impd's, because `secrets.list` returns the expanded rules.
- An oauth or github-app secret's create or update succeeds in every state that impd reports, and
  sets `status` to it. A github-app secret reports `ready`, `pending` or `failed`: impd mints on a
  request, so a failed mint stays `failed` until a later mint works. To fix a `needs_login` secret,
  the operator signs in again and sets the new refresh token as `value`.

### Grant, NetworkMember and Template

- Grant, NetworkMember and Template cover the long-lived imps that an operator keeps, such as a
  build imp that a template copies. A program grants a secret to a short-lived imp through the API
  at run time, and the provider has no resource for that.
- When the `imp` input is an imp that doesn't exist, impd refuses the create, and the create fails
  with impd's error.
- When a Grant's or a NetworkMember's imp is gone, `read` reports the resource as gone. The next
  `up` fails its create until the imp exists or the program drops the resource.
- A Grant's create and update send `filter: null` when the program's `filter` is absent, so a grant
  that exists takes the program's filter.
- A Grant whose `secret` generation changed calls `grants.add`, because the rebind deleted the old
  grant.
- `grants.add` sends the `ref` generation as `generation`, so impd refuses the grant when another
  writer rebound the secret since the plan.
- A change of a Template's `imp` or `triggers` takes a fresh copy of the imp's disk under the same
  name, which impd allows in place. `read` returns the template's `digest`, so a refresh finds a
  copy that someone else took.

### Image and ImageAlias

- A change of an Image's `source` updates it in place: impd adds or builds the image again under the
  same name, and keeps its aliases and the imps that use it.
- An Image whose `source` is a build uploads its context only when `contextDigest` or `dockerfile`
  changes. A move of the context to another folder with the same files changes nothing.
- An image pull or build succeeds when its stream yields the `image` event. When the stream throws,
  or ends without that event, the operation fails with the error.
- An ImageAlias create fails with impd's `CONFLICT` when the alias exists.
- A change of an Image's `name` fails while an alias or an imp uses the old image, because impd
  refuses the delete that the replace needs. Move the alias first, in its own apply.

## Decisions

- The provider is native and written in TypeScript, on `@impz/client`. It reuses imp's typed client,
  its Zod schemas and its error codes, and impd needs no second API for it.
  [0003](../decisions/0003-pulumi-provider-in-typescript.md)
- The provider has no resource for an imp. A program starts and ends each imp at run time, and
  Pulumi owns only the host-wide state that those programs need.
- A change of a Secret's binding rebinds the Secret in place, always with a value. The secret keeps
  its name, and the new generation carries the change to each Grant and Token through `ref`. impd
  never sends a stored value to a destination that the operator didn't pair with that value.
- impd exposes generations. Without `generation` and `staleGrantable`, neither a plan nor a refresh
  could see the `grantable` entries that a rebind leaves behind.
- An apply in CI holds a host-wide `manage` token, so a leaked token is a full impd admin, which the
  operator accepts because impd's token model can't narrow it. Give the apply its own named token,
  so the operator can revoke it alone, and reach impd only on its HTTPS port. A narrower token needs
  the grants described in the [identity design](./identity.md).
- The provider lives in the impz repo as `packages/pulumi`, and publishes as `@impz/pulumi`. It
  ships with the impd release whose API it calls.

## Builder decides

- How the provider generates its `schema.json` from imp's Zod schemas, including how the binding
  union maps onto Pulumi's `oneOf`, and how it flattens `binding` into the `secrets.add` input.
- The layout of `packages/pulumi`, and how its tests start impd, from the stand-ins in
  `@impz/testing`.
- How the provider canonicalises a binding before it compares two.
- The wording of each diagnostic.

## Out of scope

- An `Imp` resource. Programs create imps through the API at run time.
- Rotating a Token's secret in place. impd has no call for it, so the program replaces the token.
- Leases, checkpoints, backups, services, sessions and moves, which belong to one imp's life.
- OAuth clients and identity key staging, which an operator sets up once per host.
- SDKs in languages other than TypeScript. The schema supports them, and none ships until a program
  needs one.

## Open questions

- **Do Image and Template stay as they are once the [artifacts](./artifacts.md) design lands?** The
  owner settles it when artifacts reach the API. Until then, both call `images.*`.
