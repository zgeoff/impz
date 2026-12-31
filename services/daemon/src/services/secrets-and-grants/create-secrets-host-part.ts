import { SecretNameSchema } from '@impz/api';
import type { HostPart } from '../../core/definition/host-part';
import { SecretsPartSchema } from './secrets-part-schema';
import type { SecretsPart } from './secrets-part-schema';
import { listSecretRows } from './storage/list-secrets';
import type { SecretTables } from './storage/types';
import { createRestoredSecrets } from './storage/upsert-secret';

// The definition of each secret of the host, with no value. A restore brings back those whose name
// is free here.
export function createSecretsHostPart(storage: SecretTables): HostPart {
  return {
    name: 'secrets',
    isSensitive: true,
    read: async (trx) => {
      const rows = await listSecretRows(storage, trx);

      return {
        files: [],
        value: SecretsPartSchema.parse(
          rows.map((row) => ({
            name: row.name,
            kind: row.kind,
            rules: parseColumn(row.rules),
            env: parseColumn(row.env),
            generation: row.generation,
            valueFile: row.value_file,
            githubApp: parseColumn(row.github_app),
            oauth: parseColumn(row.oauth),
            createdAtMs: row.created_at,
          })),
        ),
      };
    },
    parse: (value) => {
      const parsed = SecretsPartSchema.safeParse(value);

      return parsed.success ? { restore: () => restoreSecrets(storage, parsed.data) } : null;
    },
  };
}

function parseColumn(json: string | null): unknown {
  return json === null ? null : JSON.parse(json);
}

async function restoreSecrets(storage: SecretTables, saved: SecretsPart) {
  const restored = await createRestoredSecrets(
    storage,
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

  return {
    restored,
    left: saved
      .filter((secret) => !isOwnValueFile(secret))
      .map((secret) => ({
        what: secret.name,
        why: `secret ${secret.name}: its value file is not a name impd gives`,
      })),
  };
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
