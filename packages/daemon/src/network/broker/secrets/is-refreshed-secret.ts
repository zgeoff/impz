import type { SecretRecord } from '../../../platform/db/create-checked-grant';

export function isRefreshedSecret(
  secret: Readonly<SecretRecord> | undefined,
): secret is SecretRecord {
  if (secret === undefined) {
    return false;
  }

  return (
    (secret.kind === 'oauth' && secret.oauth !== null) ||
    (secret.kind === 'github-app' && secret.githubApp !== null)
  );
}
