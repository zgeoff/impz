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
bun add '@impz/pulumi@<version>' @pulumi/pulumi@3.279.0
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

After [configuration](#configuration), run `pulumi preview` and then `pulumi up`. For more examples,
see the [Pulumi guide](../../docs/guides/pulumi.md).

## Features

- **[Secret rotation and rebinds](../../docs/guides/pulumi.md#secrets-and-tokens):** Change a
  secret's value to rotate it and keep its grants.
- **[Token replacement](../../docs/guides/pulumi.md#secrets-and-tokens):** Change the scope or imp
  patterns to replace a token.
- **[Repository access](../../docs/guides/connectors.md#github-app-secrets):** Set a repository
  scope on each grant of a GitHub App secret, with the owner of its repositories.
- **[Networks and templates](../../docs/guides/pulumi.md#networks-and-templates):** Declare
  memberships and templates for existing imps.
- **[Images](../../docs/guides/pulumi.md#images-and-aliases):** Pull an OCI image or build one from
  a local folder.
- **[Identity](../../docs/guides/pulumi.md#identity):** Fetch the host's identity trust document.

## Configuration

Use a dedicated `manage` token for all imps. Set `impz:url` to the host's HTTPS URL and store
`impz:token` as a stack secret, or pass both to an explicit provider. The provider falls back to
`IMP_TOKEN`. If you change the URL, Pulumi replaces every resource that uses the provider.
[Schema](https://github.com/zgeoff/impz/blob/main/apps/pulumi/schema.json)

## Import

To import a resource, set its `import` option to its name in impd. For an image alias, use the
alias. For a grant, use `<imp>/<secret>`. For a network member, use `<network>/<imp>`.

The next apply writes the value for an imported secret. Keep an imported token's original
credential. To adopt a locally built image, declare the build and apply the change.

## Documentation

Read the [impz documentation](../../docs/README.md) and
[architecture overview](../../docs/architecture/overview.md).
