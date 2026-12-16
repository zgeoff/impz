import { isRecord } from '@zgeoff/std';

// The issuers whose keys another issuer holds too. A row whose keys cannot be read holds none.
export function collectIssuersSharingKeys(
  rows: readonly Readonly<{ issuer: string; keys: string }>[],
): string[] {
  const holders = new Map<string, Set<string>>();

  for (const row of rows) {
    for (const x of parseKeyXs(row.keys)) {
      holders.set(x, (holders.get(x) ?? new Set()).add(row.issuer));
    }
  }

  const shared = new Set<string>();

  for (const issuers of holders.values()) {
    if (issuers.size > 1) {
      for (const issuer of issuers) {
        shared.add(issuer);
      }
    }
  }

  return [...shared];
}

function parseKeyXs(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.flatMap((key: unknown) =>
      isRecord(key) && typeof key['x'] === 'string' ? [key['x']] : [],
    );
  } catch {
    return [];
  }
}
