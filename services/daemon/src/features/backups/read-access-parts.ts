import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  listTokenRecords,
  listTokenSshKeyRecords,
} from '../../services/access/storage/list-token-records';
import { listSecretRows } from '../../services/secrets-and-grants/storage/list-secrets';
import { AccessPartSchema } from './access-part-schema';
import type { HostPart } from './backup-manifest';
import { SecretsPartSchema } from './secrets-part-schema';

export interface AccessParts {
  readonly secrets: HostPart;
  readonly tokens: HostPart;
}

// The definitions of the host's secrets, with no value, and its tokens: from the live database for a
// backup, or from the copy in a backup of version 1.
export async function readAccessParts(db: ImpDatabase): Promise<AccessParts> {
  const secrets = await listSecretRows(db);

  // the keys first, so that a key added after a token was narrowed never gets what it reached before
  const keys = await listTokenSshKeyRecords(db);
  const tokens = await listTokenRecords(db);

  return {
    secrets: {
      files: [],
      value: SecretsPartSchema.parse(
        secrets.map((row) => ({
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
    },
    tokens: {
      files: [],
      value: z.json().parse(
        AccessPartSchema.parse({
          tokens: tokens.map((token) => {
            const { createdAt, ...fields } = token;

            return Object.assign(fields, { createdAtMs: createdAt.getTime() });
          }),
          keys: keys.map((key) => {
            const { createdAt, ...fields } = key;

            return Object.assign(fields, { createdAtMs: createdAt.getTime() });
          }),
        }),
      ),
    },
  };
}

function parseColumn(json: string | null): unknown {
  return json === null ? null : JSON.parse(json);
}
