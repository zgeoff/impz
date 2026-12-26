import { BrokerRuleSchema, OAuthConfigSchema, ScopeSchema, SecretPresetSchema } from '@impz/api';
import pulumiPackage from '@pulumi/pulumi/package.json' with { type: 'json' };

// the resources of the package, by the name that the SDK files take
export const RESOURCE_NAMES = [
  'Grant',
  'Image',
  'ImageAlias',
  'Network',
  'NetworkMember',
  'Secret',
  'Template',
  'Token',
] as const;

const STRING = { type: 'string' } as const;
const STRINGS = { type: 'array', items: STRING } as const;
const SECRET_REF = '#/types/impz:index:SecretRef';

// a secret that a token or a grant points at: a Secret's `ref`, or the name of a secret that
// Pulumi doesn't manage
const SECRET_REF_PROPERTY = {
  oneOf: [STRING, { $ref: SECRET_REF }],
  description:
    "A Secret's `ref`, which carries its generation, or the name of a secret that Pulumi doesn't manage.",
} as const;

const IMAGE_SOURCE_PROPERTY = {
  oneOf: [
    { $ref: '#/types/impz:index:ImageRefSource' },
    { $ref: '#/types/impz:index:ImageBuildSource' },
  ],
  description: 'An OCI ref, `{ ref }`, or a local build, `{ build: { context, dockerfile } }`.',
} as const;

const BINDING_PROPERTY = {
  oneOf: [
    { $ref: '#/types/impz:index:StaticBinding' },
    { $ref: '#/types/impz:index:OAuthBinding' },
    { $ref: '#/types/impz:index:GithubAppBinding' },
    { $ref: '#/types/impz:index:PresetBinding' },
  ],
  description:
    'Where impd sends the secret: a static binding, an oauth binding, a github-app binding, or a preset such as `{ preset: "github" }`.',
} as const;

// The Pulumi schema of the impz package, with the enums read from the Zod schemas that impd
// validates with, so a program that the schema allows is a call impd accepts.
export function buildSchema(version: string): Record<string, unknown> {
  const presets = SecretPresetSchema.options;
  const schemes = BrokerRuleSchema.shape.scheme.options;
  const tokenFormats = OAuthConfigSchema.shape.tokenFormat.unwrap().options;

  const providerInputs = {
    url: {
      type: 'string',
      description:
        "impd's URL. The provider needs it in its config, so that a change of it replaces what the provider made.",
    },
    token: {
      type: 'string',
      secret: true,
      description:
        'An impd token that reaches every imp, with scope manage. Falls back to the IMP_TOKEN environment variable.',
    },
  };

  return {
    name: 'impz',
    displayName: 'imp',
    version,
    description:
      "Manage impd's tokens, secrets, grants, networks, images and templates with Pulumi.",
    license: 'MIT',
    repository: 'https://github.com/zgeoff/impz',
    publisher: 'imp',
    pluginDownloadURL: 'github://api.github.com/zgeoff/impz',
    meta: { moduleFormat: '(.*)' },
    language: {
      nodejs: {
        packageName: '@impz/pulumi',
        respectSchemaVersion: true,

        // the catalog's exact version, which the patch of this repo applies to
        dependencies: { '@pulumi/pulumi': pulumiPackage.version },
      },
    },
    config: { variables: providerInputs },
    provider: { description: 'The provider for impd.', inputProperties: providerInputs },
    types: {
      'impz:index:TokenGrant': {
        type: 'object',
        properties: {
          scope: STRING,
          on: {
            oneOf: [STRING, { $ref: '#/types/impz:index:TokenSelector' }],
            description: 'Use "all" or a selector.',
          },
        },
        required: ['scope', 'on'],
      },
      'impz:index:TokenSelector': {
        type: 'object',
        properties: {
          projects: STRINGS,
          names: STRINGS,
          owners: { type: 'array', items: { $ref: '#/types/impz:index:TokenOwner' } },
          labels: { type: 'object', additionalProperties: STRING },
        },
      },
      'impz:index:TokenOwner': {
        type: 'object',
        properties: { iss: STRING, sub: STRING },
        required: ['iss', 'sub'],
      },
      'impz:index:SecretRef': {
        type: 'object',
        description: "A Secret's name and the generation that impd gave its binding.",
        properties: { name: STRING, generation: STRING },
        required: ['name', 'generation'],
      },
      'impz:index:BrokerRule': {
        type: 'object',
        description: 'A host that impd sends the secret to, and the header it sets.',
        properties: {
          host: STRING,
          header: STRING,
          scheme: { type: 'string', enum: schemes.map((value) => ({ value })) },
          user: STRING,
          upstream: STRING,
          identity: { type: 'boolean' },
        },
        required: ['host', 'header', 'scheme'],
      },
      'impz:index:OAuthConfig': {
        type: 'object',
        description: 'The endpoint that impd trades the refresh token at.',
        properties: {
          tokenUrl: STRING,
          clientId: STRING,
          tokenFormat: { type: 'string', enum: tokenFormats.map((value) => ({ value })) },
        },
        required: ['tokenUrl', 'clientId'],
      },
      'impz:index:StaticBinding': {
        type: 'object',
        description: 'A secret that impd sends as it is. Set `kind` to `static`.',
        properties: {
          kind: STRING,
          rules: { type: 'array', items: { $ref: '#/types/impz:index:BrokerRule' } },
          env: STRINGS,
        },
        required: ['kind', 'rules'],
      },
      'impz:index:OAuthBinding': {
        type: 'object',
        description: 'A secret that holds a refresh token. Set `kind` to `oauth`.',
        properties: {
          kind: STRING,
          rules: { type: 'array', items: { $ref: '#/types/impz:index:BrokerRule' } },
          env: STRINGS,
          oauth: { $ref: '#/types/impz:index:OAuthConfig' },
        },
        required: ['kind', 'rules', 'oauth'],
      },
      'impz:index:GithubAppConfig': {
        type: 'object',
        description:
          'The GitHub App that impd mints tokens for. Each grant names the account whose installation of the App mints its tokens.',
        properties: {
          clientId: STRING,
          permissions: {
            type: 'object',
            additionalProperties: STRING,
            description:
              'The permissions its tokens get, such as `contents: write`, each `read`, `write` or `admin`. Left out, a token gets every permission the App has. A change needs a rebind, which revokes the secret from every imp.',
          },
        },
        required: ['clientId'],
      },
      'impz:index:GithubAppBinding': {
        type: 'object',
        description:
          "A secret that holds a GitHub App's private key, as a PEM. Set `kind` to `github-app`. impd sends installation tokens to the hosts of the `github` preset.",
        properties: {
          kind: STRING,
          githubApp: { $ref: '#/types/impz:index:GithubAppConfig' },
        },
        required: ['kind', 'githubApp'],
      },
      'impz:index:PresetBinding': {
        type: 'object',
        description: 'The hosts and headers of a known service.',
        properties: { preset: { type: 'string', enum: presets.map((value) => ({ value })) } },
        required: ['preset'],
      },
      'impz:index:ImageRefSource': {
        type: 'object',
        description: 'An image that impd pulls from an OCI ref. Pin the ref by digest.',
        properties: { ref: STRING },
        required: ['ref'],
      },
      'impz:index:ImageBuild': {
        type: 'object',
        description: 'A local folder that the provider uploads as a tar, and its Dockerfile.',
        properties: {
          context: {
            type: 'string',
            description: "The folder's absolute path.",
          },
          dockerfile: { type: 'string', description: "The Dockerfile's path in the context." },
        },
        required: ['context'],
      },
      'impz:index:ImageBuildSource': {
        type: 'object',
        description: 'An image that impd builds from a local folder.',
        properties: { build: { $ref: '#/types/impz:index:ImageBuild' } },
        required: ['build'],
      },
      'impz:index:IdentityJwk': {
        type: 'object',
        description: "One of impd's public identity keys, as a JWK.",
        properties: {
          kty: STRING,
          crv: STRING,
          x: STRING,
          y: STRING,
          kid: STRING,
          alg: STRING,
          use: STRING,
        },
        required: ['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use'],
      },
      'impz:index:IdentityRetireEntry': {
        type: 'object',
        description: 'A key that impd stops signing with, and the second when it does.',
        properties: { kid: STRING, at: { type: 'integer' } },
        required: ['kid', 'at'],
      },
      'impz:index:IdentityTrustDocument': {
        type: 'object',
        description: "impd's identity trust document: a JWK set that binds its keys to one issuer.",
        properties: {
          issuer: STRING,
          keys: { type: 'array', items: { $ref: '#/types/impz:index:IdentityJwk' } },
          retire: { type: 'array', items: { $ref: '#/types/impz:index:IdentityRetireEntry' } },
        },
        required: ['issuer', 'keys', 'retire'],
      },
      'impz:index:GrantFilter': {
        type: 'object',
        description: 'The requests that a grant allows. Name methods, paths or both.',
        properties: { methods: STRINGS, paths: STRINGS },
      },
      'impz:index:GrantScope': {
        type: 'object',
        description:
          'The repos that a grant of a github-app secret reaches, over git, REST and GraphQL.',
        properties: {
          kind: { type: 'string', description: 'Always `github-app`.' },
          owner: {
            type: 'string',
            description:
              'The user or organization login that owns the repos, such as `octo-org`. The App must be installed on it.',
          },
          repositories: {
            oneOf: [
              {
                type: 'string',
                description:
                  'The string `all`: every repo of the owner that its installation covers.',
              },
              {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Bare repo names in the owner’s account, such as `widgets`: 1 to 500 of them.',
              },
            ],
          },
        },
        required: ['kind', 'owner', 'repositories'],
      },
    },
    functions: {
      'impz:index:getIdentityJwks': {
        description: "Reads impd's identity trust document, which holds its public keys.",
        outputs: {
          properties: { document: { $ref: '#/types/impz:index:IdentityTrustDocument' } },
          required: ['document'],
        },
      },
    },
    resources: {
      'impz:index:Token': {
        description: 'An impd API token.',
        inputProperties: {
          name: STRING,
          scope: { type: 'string', enum: ScopeSchema.options.map((value) => ({ value })) },
          imps: {
            ...STRINGS,
            description: 'Imp name patterns for scope. Omit to cover every imp with that scope.',
          },
          grants: {
            type: 'array',
            items: { $ref: '#/types/impz:index:TokenGrant' },
            description:
              'Set grants instead of scope and imps. Changing grants replaces the token.',
          },
          grantable: { type: 'array', items: SECRET_REF_PROPERTY },
          imageRefPrefix: STRING,
          sshKeys: { ...STRINGS, description: 'Full SSH public key lines.' },
        },
        requiredInputs: ['name'],
        properties: {
          name: STRING,
          scope: { type: 'string', enum: ScopeSchema.options.map((value) => ({ value })) },
          imps: STRINGS,
          grants: {
            type: 'array',
            items: { $ref: '#/types/impz:index:TokenGrant' },
            description:
              'Set grants instead of scope and imps. Changing grants replaces the token.',
          },
          grantable: { type: 'array', items: SECRET_REF_PROPERTY },
          imageRefPrefix: STRING,
          sshKeys: STRINGS,
          secret: {
            type: 'string',
            secret: true,
            description:
              "The token's secret. Set on create and kept from state; absent on an imported token.",
          },
          sshKeyFingerprints: { ...STRINGS, description: "impd's fingerprint of each SSH key." },
        },
        required: ['name', 'sshKeyFingerprints'],
      },
      'impz:index:Secret': {
        description: 'A secret that impd keeps and sends on behalf of an imp.',
        inputProperties: {
          name: STRING,
          value: { type: 'string', secret: true },
          binding: BINDING_PROPERTY,
        },
        requiredInputs: ['name', 'value', 'binding'],
        properties: {
          name: STRING,
          value: {
            type: 'string',
            secret: true,
            description: 'Absent after an import, until the first update sets it.',
          },
          binding: BINDING_PROPERTY,
          ref: {
            $ref: SECRET_REF,
            description:
              'Pass it to a Token or a Grant, so a rebind reaches them in the same apply.',
          },
          status: { type: 'string', description: "An oauth secret's state in impd." },
        },
        required: ['name', 'binding', 'ref'],
      },
      'impz:index:Network': {
        description:
          'A network of imps that reach each other. Pulumi manages the network and its members, never an imp.',
        inputProperties: { name: STRING },
        requiredInputs: ['name'],
        properties: { name: STRING },
        required: ['name'],
      },
      'impz:index:NetworkMember': {
        description:
          'A long-lived imp that belongs to a network. The imp is one that Pulumi does not manage.',
        inputProperties: { network: STRING, imp: STRING },
        requiredInputs: ['network', 'imp'],
        properties: { network: STRING, imp: STRING },
        required: ['network', 'imp'],
      },
      'impz:index:Image': {
        description:
          'An image that impd keeps, added from an OCI ref or built from a local folder.',
        inputProperties: {
          name: STRING,
          source: IMAGE_SOURCE_PROPERTY,
          pinned: { type: 'boolean' },
        },
        requiredInputs: ['name', 'source'],
        properties: {
          name: STRING,
          source: IMAGE_SOURCE_PROPERTY,
          pinned: { type: 'boolean' },
          digest: { type: 'string', description: "impd's digest of the image." },
          contextDigest: {
            type: 'string',
            description:
              "sha256 over each file's path, type, mode and content in a build's context.",
          },
        },
        required: ['name', 'source', 'digest'],
      },
      'impz:index:ImageAlias': {
        description: 'A second name for an image. The create fails when the alias exists.',
        inputProperties: { alias: STRING, image: STRING },
        requiredInputs: ['alias', 'image'],
        properties: { alias: STRING, image: STRING },
        required: ['alias', 'image'],
      },
      'impz:index:Template': {
        description:
          "A copy of an imp's disk, kept as an image. The imp is one that Pulumi does not manage.",
        inputProperties: {
          name: STRING,
          imp: STRING,
          triggers: {
            ...STRINGS,
            description: "A change of any value takes a fresh copy of the imp's disk.",
          },
        },
        requiredInputs: ['name', 'imp'],
        properties: {
          name: STRING,
          imp: STRING,
          triggers: STRINGS,
          digest: { type: 'string', description: "impd's digest of the copy." },
        },
        required: ['name', 'imp', 'digest'],
      },
      'impz:index:Grant': {
        description: 'A secret that an imp may use. The imp is one that Pulumi does not manage.',
        inputProperties: {
          imp: STRING,
          secret: SECRET_REF_PROPERTY,
          filter: { $ref: '#/types/impz:index:GrantFilter' },
          scope: { $ref: '#/types/impz:index:GrantScope' },
        },
        requiredInputs: ['imp', 'secret'],
        properties: {
          imp: STRING,
          secret: SECRET_REF_PROPERTY,
          filter: { $ref: '#/types/impz:index:GrantFilter' },
          scope: { $ref: '#/types/impz:index:GrantScope' },
        },
        required: ['imp', 'secret'],
      },
    },
  };
}
