import { SECRET_PRESETS } from '@impz/api';
import type { BrokerRule, Secret, SecretBinding } from '@impz/api';

export interface CanonicalBinding {
  readonly kind: 'static' | 'oauth' | 'github-app';
  readonly rules: readonly CanonicalRule[];
  readonly env: readonly string[];
  readonly oauth: {
    readonly tokenUrl: string;
    readonly clientId: string;
    readonly tokenFormat: string;
  } | null;
  readonly githubApp: {
    readonly clientId: string;
    readonly installationId: string;

    // sorted by name, so the order a caller writes them in never counts as a change
    readonly permissions: readonly (readonly [string, string])[] | null;
  } | null;
}

interface CanonicalRule {
  readonly host: string;
  readonly header: string;
  readonly scheme: string;
  readonly user: string | null;
  readonly upstream: string | null;
  readonly identity: boolean;
}

// The shape in which two bindings compare, whatever way each was written: a preset expands to its
// rules, as impd lists them, and the lists sort.
export function buildCanonicalBinding(binding: SecretBinding): CanonicalBinding {
  if ('preset' in binding) {
    const preset = SECRET_PRESETS[binding.preset];

    return {
      kind: preset.kind,
      rules: buildCanonicalRules(preset.rules),
      env: [...preset.env].toSorted(),
      oauth: null,
      githubApp: null,
    };
  }

  if (binding.kind === 'github-app') {
    const preset = SECRET_PRESETS.github;

    return {
      kind: 'github-app',
      rules: buildCanonicalRules(preset.rules),
      env: [...preset.env].toSorted(),
      oauth: null,
      githubApp: {
        clientId: binding.githubApp.clientId,
        installationId: binding.githubApp.installationId,
        permissions: buildCanonicalPermissions(binding.githubApp.permissions),
      },
    };
  }

  if (binding.kind === 'oauth') {
    return {
      kind: 'oauth',
      rules: buildCanonicalRules(binding.rules),
      env: [...(binding.env ?? [])].toSorted(),
      oauth: { ...binding.oauth },
      githubApp: null,
    };
  }

  return {
    kind: 'static',
    rules: 'rules' in binding ? buildCanonicalRules(binding.rules) : [],
    env: 'env' in binding ? [...(binding.env ?? [])].toSorted() : [],
    oauth: null,
    githubApp: null,
  };
}

export function buildCanonicalSecret(secret: Readonly<Secret>): CanonicalBinding {
  return {
    kind: secret.kind,
    rules: buildCanonicalRules(secret.rules),
    env: [...secret.env].toSorted(),
    oauth:
      secret.oauth === undefined
        ? null
        : {
            tokenUrl: secret.oauth.tokenUrl,
            clientId: secret.oauth.clientId,
            tokenFormat: secret.oauth.tokenFormat,
          },
    githubApp:
      secret.githubApp === undefined
        ? null
        : {
            clientId: secret.githubApp.clientId,
            installationId: secret.githubApp.installationId,
            permissions: buildCanonicalPermissions(secret.githubApp.permissions),
          },
  };
}

export function isSameBinding(left: CanonicalBinding, right: CanonicalBinding): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// A rebind changes what impd sends and where. The `env` list alone is a rotation.
export function isRebind(left: CanonicalBinding, right: CanonicalBinding): boolean {
  return !isSameBinding({ ...left, env: [] }, { ...right, env: [] });
}

function buildCanonicalRules(rules: readonly BrokerRule[]): CanonicalRule[] {
  return rules
    .map((rule) => ({
      host: rule.host,
      header: rule.header,
      scheme: rule.scheme,
      user: rule.user ?? null,
      upstream: rule.upstream ?? null,
      identity: rule.identity === true,
    }))
    .toSorted((left, right) => left.host.localeCompare(right.host));
}

function buildCanonicalPermissions(
  permissions: Readonly<Record<string, string>> | undefined,
): (readonly [string, string])[] | null {
  return permissions === undefined
    ? null
    : Object.entries(permissions).toSorted(([left], [right]) => left.localeCompare(right));
}
