import type { HostPart } from '../../core/definition/host-part';
import type { Json } from '../../core/tables/types';
import { requireReadablePart } from './parse-backup-manifest';
import type { SavedPart } from './types';

// Reads what the backup has of each part, so that one this host can't read refuses the restore
// before it changes anything.
export function parseSavedParts(
  parts: readonly HostPart[],
  values: Readonly<Record<string, Json>>,
): SavedPart[] {
  return parts.flatMap((part) => {
    const value = values[part.name];

    return value === undefined
      ? []
      : [{ name: part.name, saved: requireReadablePart(part, value) }];
  });
}
