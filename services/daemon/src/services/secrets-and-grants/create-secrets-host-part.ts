import { SecretNameSchema } from '@impz/api';
import type { HostPart } from '../../core/definition/host-part';
import type { Left } from '../../core/definition/types';
import { SecretsPartSchema } from './secrets-part-schema';
import type { SecretsPart } from './secrets-part-schema';
import { listSecretRows } from './storage/list-secrets';
import { parseSecretColumns } from './storage/parse-secret-columns';
import type { SecretRow, SecretTables } from './storage/types';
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
  const rows: SecretRow[] = [];
  const left: Left[] = [];

  for (const secret of saved) {
    const row = toSecretRow(secret);
    const why = findSecretProblem(secret, row);

    if (why === null) {
      rows.push(row);
    } else {
      left.push({ what: secret.name, why: `secret ${secret.name}: ${why}` });
    }
  }

  return { restored: await createRestoredSecrets(storage, rows), left };
}

function toSecretRow(secret: SecretsPart[number]): SecretRow {
  return {
    name: secret.name,
    kind: secret.kind,
    rules: JSON.stringify(secret.rules),
    env: JSON.stringify(secret.env),
    generation: secret.generation,
    value_file: secret.valueFile,
    github_app: secret.githubApp === null ? null : JSON.stringify(secret.githubApp),
    oauth: secret.oauth === null ? null : JSON.stringify(secret.oauth),
    created_at: secret.createdAtMs,
  };
}

// One row that impd can't read breaks the list of every secret, so such a secret stays out.
function findSecretProblem(secret: SecretsPart[number], row: SecretRow): string | null {
  if (!isOwnValueFile(secret)) {
    return 'its value file is not a name impd gives';
  }

  try {
    parseSecretColumns(row);

    return null;
  } catch {
    return "this impd can't read it, as when a newer impd wrote it; make it again, or upgrade this host and restore again";
  }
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
