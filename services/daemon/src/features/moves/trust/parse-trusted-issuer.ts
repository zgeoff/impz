import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import * as z from 'zod';
import type { Rows } from '../generated-tables';
import type { TrustedIssuer } from './types';

// The trusted host of a stored row, or null for a row that holds no host key.
export function parseTrustedIssuer(row: Rows['own']['trusted_issuers']): TrustedIssuer | null {
  const keys = parseKeys(row.keys);

  if (row.kind !== 'host' || keys === null) {
    return null;
  }

  return {
    issuer: row.issuer,
    kind: row.kind,
    name: row.name,
    keys,
    url: row.url,
    isGrantsKept: row.isGrantsKept === 1,
    createdAt: new Date(row.createdAtMs),
  };
}

const KeysSchema = z.array(HostKeySchema).min(1);

function parseKeys(text: string): HostKey[] | null {
  try {
    const parsed = KeysSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
