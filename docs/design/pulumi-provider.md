# Pulumi provider

- **Status:** draft
- **Decision records:** [0003](../decisions/0003-pulumi-provider-in-typescript.md)

An operator sets up impd's host-wide state by hand, with `impz token`, `impz secret`, `impz grant`,
`impz net`, `impz image` and `impz template`, often over SSH into the host. The Pulumi provider
`impz` turns each of these into a Pulumi resource, so a Pulumi program declares impd's state next to
the workloads that use it, and an apply sets it, rotates it and finds drift. The provider is a
native Pulumi provider written in TypeScript, and it calls impd only through `@impz/client`.

The provider manages 8 resources and 1 data source: Token, Secret, Grant, Network, NetworkMember,
Image, ImageAlias, Template and `getIdentityJwks`. impd's API changes first, in a PR of its own: it
exposes the secret generations it already stores, so the provider sees when a rebind of a secret
leaves grants and tokens behind, and it gains 2 small inputs.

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

const trust = impz.getIdentityJwksOutput({}, { provider: host });
// trust.document → { issuer: 'examplehost', keys: [{ kid: 'k1', kty: 'OKP', crv: 'Ed25519', x: '…' }] }
```

### impd's API changes

impd already stores a generation for each secret, and the generation of each secret in a token's
`grantable` list when the token last set it. A rebind gives the secret a new generation. A rotation
of its value keeps it. impd reports the feature `secretGenerations` once it serves these changes.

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

// secrets.add input
type SecretAdd = {
  // …existing fields
  value?: string; // absent only with replace: true; impd keeps the value it holds
};

// grants.add input
type GrantAdd = {
  // …existing fields
  filter?: GrantFilter | null; // null clears the filter; absent keeps it, as before
};
```

### Resources

Every input accepts a Pulumi `Input<T>`. Each Pulumi ID is the resource's name in impd, except for
Grant and NetworkMember, whose ID joins two names with `/`. A name in impd never holds a `/`.

```ts
// provider config
interface ProviderArgs {
  url: string; // falls back to IMP_URL
  token: Secret<string>; // falls back to IMP_TOKEN
}

// a secret that a Token or a Grant points at: a Secret resource's `ref`, or the name of a secret that Pulumi doesn't manage
type SecretRef = string | { name: string; generation: string };

interface TokenArgs {
  name: string;
  scope: 'read' | 'exec' | 'manage'; // a change replaces the token
  imps?: string[]; // a change replaces the token; absent means every imp
  grantable?: SecretRef[];
  imageRefPrefix?: string;
  sshKeys?: string[]; // full public keys, compared by fingerprint
}
interface TokenOutputs extends TokenArgs {
  secret?: Secret<string>; // set on create; absent on a token that `pulumi import` adopted
}

interface SecretArgs {
  name: string;
  value: Secret<string>;
  binding: StaticBinding | OAuthBinding | PresetBinding; // @impz/api's binding shapes, without the older `kind: <preset>` and `kind: 'custom'` forms
}
interface SecretOutputs extends SecretArgs {
  ref: { name: string; generation: string };
  status?: 'ready' | 'pending' | 'needs_login'; // oauth secrets only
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
  contextDigest?: string; // sha256 of the build context's tar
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

// identity.jwks
function getIdentityJwks(): Promise<{ document: IdentityTrustDocument }>; // @impz/api's IdentityTrustDocument
```

Each resource calls these procedures, and only these.

| Resource      | Create                                     | Update                                  | Delete            | Read             |
| ------------- | ------------------------------------------ | --------------------------------------- | ----------------- | ---------------- |
| Token         | `tokens.create`, then `tokens.addKey`      | `tokens.update`, `addKey`, `removeKey`  | `tokens.delete`   | `tokens.list`    |
| Secret        | `secrets.add`                              | `secrets.add` with `replace`            | `secrets.delete`  | `secrets.list`   |
| Grant         | `grants.add`                               | `grants.add`                            | `grants.delete`   | `grants.details` |
| Network       | `networks.create`                          | none                                    | `networks.delete` | `networks.list`  |
| NetworkMember | `networks.join`                            | none                                    | `networks.leave`  | `networks.list`  |
| Image         | `images.addStream` or `buildStream`, `pin` | `images.pin`, `images.unpin`            | `images.delete`   | `images.list`    |
| ImageAlias    | `images.alias`                             | `images.alias`                          | `images.unalias`  | `images.list`    |
| Template      | `images.addStream` with `{ imp, name }`    | `images.addStream` with `{ imp, name }` | `images.delete`   | `images.list`    |

## Constraints

- The provider calls impd only through `@impz/client`, and ships at the same imp release as impd.
- At configure, the provider refuses an impd that lacks the feature `secretGenerations`, and a token
  whose `imps` isn't `null`, because a token for some imps sees only some of impd's state.
- Every resource supports `pulumi import` by its ID, and `read` returns impd's current state, so
  `pulumi refresh` finds drift.
- Token `secret`, Secret `value` and the provider's `token` are Pulumi secrets in every input,
  output and state file. The provider never writes them to a log, a diagnostic or an error.
- When impd refuses a call, the provider fails the operation with impd's error code and message, and
  never retries a refusal.

### Token

- A change of `scope` or `imps` replaces the token, deleting the old one first, because
  `tokens.update` changes neither. Each holder of the old `secret` fails until it gets the new one.
- A change of a `grantable` entry's generation, or a name in `staleGrantable` on read, makes the
  provider send `tokens.update` with the program's names, which records each secret's current
  generation. When one of the names has no secret, impd refuses the update, and the update fails.
- When `grantable` drops a name, impd deletes that secret's grants on every imp the token covers. A
  refresh then finds each Grant resource that held one gone.
- The provider compares `imps`, `grantable` and `sshKeys` as sets. An absent `grantable` and an
  empty one are equal, and so are an absent `imps` and impd's `null`.
- The provider compares `sshKeys` by the fingerprint impd computes, which `tokens.list` returns.

### Secret

- impd never returns a secret's value, so the provider compares `value` only with the value in
  Pulumi's state, and a refresh never reports a changed value.
- A Secret that `pulumi import` adopted keeps impd's value until the program's `value` changes. The
  first change sends it.
- A change of `value`, or of the binding's `env` alone, calls `secrets.add` with `replace: true`.
  impd keeps the generation and the grants.
- A change of the binding's kind, rules or oauth settings calls `secrets.add` with `replace: true`
  and `rebind: true`, and with `value` only when `value` also changed. impd keeps the secret's name,
  drops its grants and gives it a new generation, so `ref` changes, and every Grant and Token that
  holds the `ref` updates in the same apply.
- The provider expands a preset with `SECRET_PRESETS` before it compares a binding with impd's,
  because `secrets.list` returns the expanded rules.
- An oauth secret's create or update succeeds in every state that impd reports, and sets `status` to
  it. To fix a `needs_login` secret, the owner signs in again and sets the new refresh token as
  `value`.

### Grant, NetworkMember and Template

- Use Grant, NetworkMember and Template for long-lived imps that an operator keeps, such as a build
  imp that a template copies. Grant a secret to a short-lived imp through the API at run time.
- When the `imp` input is an imp that doesn't exist, impd refuses the create, and the create fails
  with impd's error.
- When `grants.details` or `networks.list` shows that a Grant's or a NetworkMember's imp is gone,
  `read` removes the resource from state, and the next `up` fails its create until the imp exists or
  the program drops the resource.
- A Grant create takes over a grant that exists with the same imp and secret, because `grants.add`
  replaces it.
- A Grant whose `secret` generation or `filter` changed calls `grants.add`, with `filter: null` when
  the program's `filter` is absent.
- A change of a Template's `triggers` takes a fresh copy of the imp's disk under the same name,
  which impd allows in place.

### Image and ImageAlias

- A change of an Image's `source` replaces the image, deleting the old one first, because impd holds
  one image per name. While an imp or an alias uses the image, impd refuses the delete, and the
  replace fails.
- An Image built from a context re-uploads it only when `contextDigest` changes. The provider
  computes the tar the way `impz image build` does, with `@impz/local-tar`.
- The provider waits for the last event of `images.addStream` and `images.buildStream`, so an apply
  waits for a pull or a build to finish. A failed event fails the operation with impd's error.
- An ImageAlias create fails when the alias already points at another image, because `images.alias`
  moves an alias that exists.

## Decisions

- **A native provider in TypeScript, on `@impz/client`.** It reuses imp's typed client and its Zod
  schemas, and needs no second API on impd.
  [0003](../decisions/0003-pulumi-provider-in-typescript.md)
- **No resource for an imp.** A program starts and ends each imp at run time, and Pulumi owns only
  the host-wide state that those programs need.
- **A binding change rebinds the Secret in place.** The secret keeps its name and the broker keeps
  serving it, and the new generation carries the change to each Grant and Token through `ref`.
- **impd exposes generations.** Without `generation` and `staleGrantable`, neither a plan nor a
  refresh could see the grants and the `grantable` entries that a rebind leaves behind.
- **The provider lives in the impz repo as `packages/pulumi`, and publishes as `@impz/pulumi`.** It
  ships with the impd release whose API it calls.

## Builder decides

- How the provider generates its `schema.json` from imp's Zod schemas, including how the binding
  union maps onto Pulumi's `oneOf`, and how it flattens `binding` into the `secrets.add` input.
- The layout of `packages/pulumi`, and how its tests start impd, from the stand-ins in
  `@impz/testing`.
- How the provider canonicalises a binding before it compares two.
- How the provider reports a create that fails after `tokens.create` succeeds, such as a failed
  `addKey`.
- The wording of each diagnostic.

## Out of scope

- An `Imp` resource. Programs create imps through the API at run time.
- Rotating a Token's secret in place. impd has no call for it, so the program replaces the token.
- Leases, checkpoints, backups, services, sessions and moves, which belong to one imp's life.
- OAuth clients and identity key staging, which an operator sets up once per host.
- SDKs in languages other than TypeScript. The schema supports them, and none ships until a program
  needs one.

## Open questions

- **What token does an apply use, and where does it run?** The owner settles it, from a security
  design of its own. The provider needs a token for every imp with scope `manage`. Such a token can
  also mint more tokens, exec into every imp and destroy imps, and impd's token model can't narrow
  it. A CI job that holds one is a full impd admin. The option on the table is an allowlist of
  procedures on a token, enforced on every entry point, with a short-lived token that impd issues
  after it checks the CI job's OIDC identity. Until the owner settles it, an operator runs the apply
  on the host, over loopback, and no CI job holds such a token.
- **Does the plugin run on Bun, or as a bundled Node program?** Settle it with a spike. Pulumi's
  TypeScript provider guide requires Node 20 or later and `google-protobuf` 3.21.4. Until the spike,
  the plan is a Node bundle.
- **How does the plugin reach a program?** Settle it with a spike, starting with Pulumi's
  `pluginDownloadURL` against a GitHub release asset. Until then, a program points
  `plugins.providers` in its `Pulumi.yaml` at a local path.
- **Do Image and Template stay as they are once the [artifacts](./artifacts.md) design lands?** The
  owner settles it when artifacts reach the API. Until then, both call `images.*`.
