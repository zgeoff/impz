import {
  BrokerRuleSchema,
  GithubAppConfigSchema,
  GrantFilterSchema,
  GrantScopeSchema,
  OAuthConfigSchema,
  SecretKindSchema,
} from '@impz/api';
import type {
  BrokerRule,
  GithubAppConfig,
  GrantFilter,
  GrantScope,
  OAuthConfig,
  SecretKind,
} from '@impz/api';
import * as z from 'zod';
import type { SecretRow } from './types';

interface SecretColumns {
  readonly kind: SecretKind;
  readonly rules: BrokerRule[];
  readonly env: string[];
  readonly oauth: OAuthConfig | null;
  readonly githubApp: GithubAppConfig | null;
}

export function parseSecretColumns(
  row: Readonly<Pick<SecretRow, 'kind' | 'rules' | 'env' | 'oauth' | 'github_app'>>,
): SecretColumns {
  return {
    kind: parseKind(row.kind),
    rules: parseRules(row.rules),
    env: parseEnv(row.env),
    oauth: parseOAuth(row.oauth),
    githubApp: parseGithubApp(row.github_app),
  };
}

// The columns a secret's row and its grants keep as JSON text, read through the lenient schemas, so
// a row that a newer impd wrote still reads.
const RulesSchema = z.array(BrokerRuleSchema);
const EnvSchema = z.array(z.string());

export function parseRules(json: string): BrokerRule[] {
  return RulesSchema.parse(JSON.parse(json));
}

export function parseEnv(json: string): string[] {
  return EnvSchema.parse(JSON.parse(json));
}

export function parseFilter(json: string | null): GrantFilter | null {
  return json === null ? null : GrantFilterSchema.parse(JSON.parse(json));
}

export function parseScope(json: string | null): GrantScope | null {
  return json === null ? null : GrantScopeSchema.parse(JSON.parse(json));
}

export function parseKind(kind: string): SecretKind {
  return SecretKindSchema.parse(kind);
}

// A stored binding says clientId where the API says clientID.
const StoredClientSchema = z.looseObject({ clientId: z.string() }).transform((stored) => {
  const { clientId, ...rest } = stored;

  return { ...rest, clientID: clientId };
});

const StoredGithubAppSchema = StoredClientSchema.pipe(GithubAppConfigSchema);
const StoredOAuthSchema = StoredClientSchema.pipe(OAuthConfigSchema);

export function parseGithubApp(json: string | null): GithubAppConfig | null {
  return json === null ? null : StoredGithubAppSchema.parse(JSON.parse(json));
}

function parseOAuth(json: string | null): OAuthConfig | null {
  return json === null ? null : StoredOAuthSchema.parse(JSON.parse(json));
}
