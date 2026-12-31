import * as z from 'zod';
import type { HostPart } from '../../core/definition/host-part';
import { AccessPartSchema } from './access-part-schema';
import type { TokenStore } from './auth/token-store';
import { listTokenRecords, listTokenSshKeyRecords } from './storage/list-token-records';
import type { AccessTables } from './storage/types';

// Each token of the host, by the hash of its secret, with its rights and its SSH keys. A restore
// brings back those whose name is free here.
export function createAccessHostPart(
  storage: AccessTables,
  tokens: Pick<TokenStore, 'createRestored'>,
): HostPart {
  return {
    name: 'access',
    isSensitive: true,
    read: async (trx) => {
      const listed = await listTokenRecords(storage, trx);
      const keys = await listTokenSshKeyRecords(storage, trx);

      return {
        files: [],
        value: z.json().parse(
          AccessPartSchema.parse({
            tokens: listed.map((token) => {
              const { createdAt, ...fields } = token;

              return Object.assign(fields, { createdAtMs: createdAt.getTime() });
            }),
            keys: keys.map((key) => {
              const { createdAt, ...fields } = key;

              return Object.assign(fields, { createdAtMs: createdAt.getTime() });
            }),
          }),
        ),
      };
    },
    parse: (value) => {
      const parsed = AccessPartSchema.safeParse(value);

      if (!parsed.success) {
        return null;
      }

      return {
        restore: async () => {
          const made = await tokens.createRestored(
            parsed.data.tokens.map((token) => {
              const { createdAtMs, ...fields } = token;

              return Object.assign(fields, { createdAt: new Date(createdAtMs) });
            }),
            parsed.data.keys.map((key) => {
              const { createdAtMs, ...fields } = key;

              return Object.assign(fields, { createdAt: new Date(createdAtMs) });
            }),
          );

          return {
            restored: made.restored,
            left: made.skipped.map((token) => ({ what: token.name, why: token.reason })),
          };
        },
      };
    },
  };
}
