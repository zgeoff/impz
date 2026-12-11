# Manage impz resources with Pulumi

[Install the provider and run the first example](../../packages/pulumi/README.md#install). Create
each imp before declaring its grants, network memberships or templates. Run `pulumi preview` before
applying changes.

## Choose a host

To use a specific host, pass its provider to resources and calls.

```ts
import {
  Image,
  ImageAlias,
  Network,
  NetworkMember,
  Provider,
  Template,
  Token,
  getIdentityJwks,
  getIdentityJwksOutput,
} from '@impz/pulumi';
import { Config } from '@pulumi/pulumi';

const config = new Config('impz');
const provider = new Provider('lab', {
  url: config.require('url'),
  token: config.requireSecret('token'),
});
const options = { provider };
```

## Secrets and tokens

Add the [secret and grant example](../../packages/pulumi/README.md#usage) to your program. Pass
`options` to both constructors if you use an explicit provider. Use the secret's `ref` in grants and
tokens so Pulumi updates them after a rebind. To rotate a secret, change its value.

```ts
const runner = new Token(
  'runner',
  {
    name: 'runner',
    scope: 'manage',
    imps: ['builder'],
    grantable: [key.ref],
  },
  options,
);
```

When you change a token's scope or imp patterns, Pulumi deletes the old token before creating its
replacement.

## Images and aliases

```ts
const image = new Image(
  'worker',
  {
    name: 'worker',
    source: { ref: 'docker.io/library/alpine:3.22' },
  },
  options,
);

const alias = new ImageAlias(
  'current',
  {
    alias: 'worker-current',
    image: image.name,
  },
  options,
);
```

To build locally, use `source: { build: { context: '.', dockerfile: 'Dockerfile' } }`. Before you
rename an image, move its aliases in a separate apply and check that no imps use the image.

## Networks and templates

```ts
const network = new Network('build', { name: 'build' }, options);
const member = new NetworkMember(
  'builder',
  {
    imp: 'builder',
    network: network.name,
  },
  options,
);
const template = new Template(
  'builder-base',
  {
    imp: 'builder',
    name: 'builder-base',
  },
  options,
);
```

## Identity

Use `getIdentityJwksOutput` for a Pulumi output, or await `getIdentityJwks` for the result.

```ts
export const trust = getIdentityJwksOutput(options).document;
const trustResult = await getIdentityJwks(options);
const document = trustResult.document;
```

See the [provider schema](https://github.com/zgeoff/impz/blob/main/packages/pulumi/schema.json) for
resource arguments and output types.
