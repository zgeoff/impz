import { SecretNameSchema } from '@impz/api';
import type { BackupRestore } from '@impz/api';
import type * as z from 'zod';
import { createRestoredSecrets } from '../../platform/db/create-restored-secrets';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import type { TokenStore } from '../../services/access/auth/token-store';
import { AccessPartSchema } from './access-part-schema';
import type { AccessParts } from './read-access-parts';
import { SecretsPartSchema } from './secrets-part-schema';
import type { SecretsPart } from './secrets-part-schema';

export type RestoredAccess = NonNullable<BackupRestore['database']>;

// Brings back the definitions of secrets and the tokens that aren't here. What is here wins.
export async function createRestoredAccess(
  db: ImpDatabase,
  tokens: Pick<TokenStore, 'createRestored'>,
  parts: AccessParts,
): Promise<RestoredAccess> {
  const saved = requireReadable('secrets', SecretsPartSchema.safeParse(parts.secrets.value));
  const access = requireReadable('access', AccessPartSchema.safeParse(parts.tokens.value));

  const refused = saved
    .filter((secret) => !isOwnValueFile(secret))
    .map((secret) => ({
      name: secret.name,
      reason: `secret ${secret.name}: its value file is not a name impd gives`,
    }));

  const secrets = await createRestoredSecrets(
    db,
    saved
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

function requireReadable<Output>(name: string, result: z.ZodSafeParseResult<Output>): Output {
  if (!result.success) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the part ${name} of the backup can't be read, as when a newer impd wrote it: upgrade this host`,
    });
  }

  return result.data;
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
