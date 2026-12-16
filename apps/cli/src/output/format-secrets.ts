import type { BrokerRule, Secret } from '@impz/api';
import { formatTable } from './format-output';

export function formatSecrets(secrets: readonly Secret[]): string {
  return formatTable(
    ['NAME', 'KIND', 'STATE', 'PERMISSIONS', 'HOSTS', 'IMPS'],
    secrets.map((secret) => [
      secret.name,
      secret.kind,
      formatSecretState(secret),
      formatPermissions(secret),
      secret.rules.map((rule) => formatRule(rule)).join(','),
      secret.imps.length === 0 ? '-' : secret.imps.join(','),
    ]),
  );
}

function formatSecretState(secret: Readonly<Secret>): string {
  if (secret.githubApp !== undefined) {
    const app = secret.githubApp;

    if (app.status === 'ready') {
      return app.lastMintAt === null ? 'ready' : `ready (minted ${app.lastMintAt.toISOString()})`;
    }

    return app.error === null ? app.status : `${app.status} (${app.error})`;
  }

  const oauth = secret.oauth;

  if (oauth === undefined) {
    return '-';
  }

  if (oauth.status === 'ready') {
    return oauth.expiresAt === null ? 'ready' : `ready until ${oauth.expiresAt.toISOString()}`;
  }

  if (oauth.status === 'pending') {
    return oauth.error === null ? 'pending' : `pending (${oauth.error})`;
  }

  return `needs_login (${oauth.error ?? 'unknown'})`;
}

function formatPermissions(secret: Readonly<Secret>): string {
  if (secret.githubApp === undefined) {
    return '-';
  }

  const permissions = secret.githubApp.permissions;

  return permissions === undefined
    ? 'all'
    : Object.entries(permissions)
        .map(([name, level]) => `${name}=${level}`)
        .join(',');
}

function formatRule(rule: Readonly<BrokerRule>): string {
  const target = rule.upstream === undefined ? rule.host : `${rule.host} -> ${rule.upstream}`;

  return rule.identity === true ? `${target} (identity)` : target;
}
