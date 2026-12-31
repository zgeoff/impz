import { SecretNameSchema } from '@impz/api';
import type { BackupRestore } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { TokenStore } from '../../services/access/auth/token-store';
import { createRestoredSecrets } from '../../services/secrets-and-grants/storage/upsert-secret';
import type { SavedAccess } from './parse-access-parts';
import type { SecretsPart } from './secrets-part-schema';

export type RestoredAccess = NonNullable<BackupRestore['database']>;

// Brings back the definitions of secrets and the tokens that aren't here. What is here wins.
export async function createRestoredAccess(
  db: ImpDatabase,
  tokens: Pick<TokenStore, 'createRestored'>,
  access: SavedAccess,
): Promise<RestoredAccess> {
  const refused = access.secrets
    .filter((secret) => !isOwnValueFile(secret))
    .map((secret) => ({
      name: secret.name,
      reason: `secret ${secret.name}: its value file is not a name impd gives`,
    }));

  const secrets = await createRestoredSecrets(
    db,
    access.secrets
      .filter((secret) => isOwnValueFile(secret))
      .map((secret) => ({
        name: secret.name,
        kind: secret.kind,
        rules: JSON.stringify(secret.rules),
        env: JSON.stringify(secret.env),
        generation: secret.generation,
        value_file: secret.valueFile,
        github_app: secret.githubApp === null ? null : JSON.stringify(secret.githubApp),
        oauth: secret.oauth === null ? null : JSON.stringify(secret.oauth),
        created_at: secret.createdAtMs,
      })),
  );

  const made = await tokens.createRestored(
    access.tokens.map((token) => {
      const { createdAtMs, ...fields } = token;

      return Object.assign(fields, { createdAt: new Date(createdAtMs) });
    }),
    access.keys.map((key) => {
      const { createdAtMs, ...fields } = key;

      return Object.assign(fields, { createdAt: new Date(createdAtMs) });
    }),
  );

  return { tokens: made.restored, secrets, skipped: [...refused, ...made.skipped] };
}

// The broker reads and removes a value file by its name in the secrets
// directory, so a row from an altered copy may name only `<name>` or
// `<name>.<16 hex>`, never a file outside it.
function isOwnValueFile(secret: SecretsPart[number]): boolean {
  if (!SecretNameSchema.safeParse(secret.name).success) {
    return false;
  }

  const suffix = secret.valueFile.slice(secret.name.length);

  return (
    secret.valueFile.startsWith(secret.name) && (suffix === '' || /^\.[0-9a-f]{16}$/v.test(suffix))
  );
}
