<div align="center">
  <h1>@impz/pulumi</h1>

  <p>
    <a href="https://www.npmjs.com/package/@impz/pulumi"><img src="https://img.shields.io/npm/v/@impz/pulumi" alt="npm version"></a>
    <a href="https://github.com/zgeoff/impz/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>

  <p>
    <a href="https://github.com/zgeoff/impz/blob/main/docs/README.md">Documentation</a>
  </p>
</div>

**@impz/pulumi** manages impd access, networks, images, and templates from your Pulumi program.

## Install

Use the Pulumi CLI with Bun support and put `bun` on `PATH`. Set `runtime: bun` in `Pulumi.yaml`.
Replace `<version>` with the version of impd you run.

```sh
bun add '@impz/pulumi@<version>' @pulumi/pulumi@3.278.0
```

Pulumi downloads the matching release plugin for Linux or macOS on amd64 and arm64. On x86-64 NixOS,
follow the [NixOS plugin setup](../../docs/guides/nixos.md#the-pulumi-plugin).

## Usage

Set the stack secret `repoKey`. Use this program to grant the secret to the existing imp `builder`.

```ts
import { Grant, Secret } from '@impz/pulumi';
import { Config } from '@pulumi/pulumi';

const key = new Secret('repo-key', {
  name: 'repo-key',
  value: new Config().requireSecret('repoKey'),
  binding: { preset: 'github' },
});
const grant = new Grant('builder-repo-key', { imp: 'builder', secret: key.ref });
```

After [configuration](#configuration), run `pulumi preview` and then `pulumi up`.

## Features

- **[Secret rotation and rebinds](../../docs/guides/connectors.md#rotate-or-rebind):** To rotate a
  secret and keep its grants, change its value. Pass the secret's `ref` to grants and token
  `grantable` entries so Pulumi restores grants and updates token access after a rebind.
- **[Token replacement](../../docs/guides/tokens.md):** When you change a token's scope or imp
  patterns, Pulumi deletes the old token before creating its replacement.
- **[Repository access](../../docs/guides/connectors.md#github-app-secrets):** Set a repository
  scope on each grant of a GitHub App secret.
- **Networks and templates:** Create imps outside Pulumi before declaring their network memberships,
  grants, or templates.
- **[Images](../../docs/guides/images.md):** Pull an OCI image or build from a local folder. Before
  renaming an image, move its aliases in a separate apply and check that no imps use the image.
- **[Identity](../../docs/guides/imp-identity.md):** Fetch the trust document with
  `getIdentityJwks`.

## Configuration

Use a dedicated `manage` token for all imps. Set `impz:url` to the host's HTTPS URL and store
`impz:token` as a stack secret, or pass both to an explicit provider. The provider falls back to
`IMP_TOKEN`. If you change the URL, Pulumi replaces every resource that uses the provider.
[Schema](https://github.com/zgeoff/impz/blob/main/packages/pulumi/schema.json)

## Import

To import a resource, set its `import` option to its name in impd. For an image alias, use the
alias. For a grant, use `<imp>/<secret>`. For a network member, use `<network>/<imp>`.

The next apply writes the value for an imported secret. Keep an imported token's original
credential. To adopt a locally built image, declare the build and apply the change.

## Documentation

Read the [impz documentation](../../docs/README.md) and
[architecture overview](../../docs/architecture/overview.md).
