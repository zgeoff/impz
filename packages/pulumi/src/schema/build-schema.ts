import { BrokerRuleSchema, OAuthConfigSchema, ScopeSchema, SecretPresetSchema } from '@impz/api';
import pulumiPackage from '@pulumi/pulumi/package.json' with { type: 'json' };

// the resources of the package, by the name that the SDK files take
export const RESOURCE_NAMES = ['Grant', 'Secret', 'Token'] as const;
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

const BINDING_PROPERTY = {
  oneOf: [
    { $ref: '#/types/impz:index:StaticBinding' },
    { $ref: '#/types/impz:index:OAuthBinding' },
    { $ref: '#/types/impz:index:PresetBinding' },
  ],
  description:
    'Where impd sends the secret: a static binding, an oauth binding, or a preset such as `{ preset: "github" }`.',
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
    description: "Manage impd's tokens, secrets and grants with Pulumi.",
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
      'impz:index:PresetBinding': {
        type: 'object',
        description: 'The hosts and headers of a known service.',
        properties: { preset: { type: 'string', enum: presets.map((value) => ({ value })) } },
        required: ['preset'],
      },
      'impz:index:GrantFilter': {
        type: 'object',
        description: 'The requests that a grant allows. Name methods, paths or both.',
        properties: { methods: STRINGS, paths: STRINGS },
      },
    },
    resources: {
      'impz:index:Token': {
        description: 'An impd API token.',
        inputProperties: {
          name: STRING,
          scope: { type: 'string', enum: ScopeSchema.options.map((value) => ({ value })) },
          imps: { ...STRINGS, description: 'Imp name patterns. Absent means every imp.' },
          grantable: { type: 'array', items: SECRET_REF_PROPERTY },
          imageRefPrefix: STRING,
          sshKeys: { ...STRINGS, description: 'Full SSH public key lines.' },
        },
        requiredInputs: ['name', 'scope'],
        properties: {
          name: STRING,
          scope: { type: 'string', enum: ScopeSchema.options.map((value) => ({ value })) },
          imps: STRINGS,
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
        required: ['name', 'scope', 'sshKeyFingerprints'],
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
      'impz:index:Grant': {
        description: 'A secret that an imp may use. The imp is one that Pulumi does not manage.',
        inputProperties: {
          imp: STRING,
          secret: SECRET_REF_PROPERTY,
          filter: { $ref: '#/types/impz:index:GrantFilter' },
        },
        requiredInputs: ['imp', 'secret'],
        properties: {
          imp: STRING,
          secret: SECRET_REF_PROPERTY,
          filter: { $ref: '#/types/impz:index:GrantFilter' },
        },
        required: ['imp', 'secret'],
      },
    },
  };
}
