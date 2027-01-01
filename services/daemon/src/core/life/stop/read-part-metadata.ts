import type { JsonValue } from '@bufbuild/protobuf';
import invariant from 'tiny-invariant';
import type { ReadSnapshotMetadata, StopPart } from './types';

// What every part keeps beside the memory of a sleep, in one record
export async function readPartMetadata(
  parts: readonly StopPart[],
  dial: Parameters<ReadSnapshotMetadata>[0],
): Promise<Readonly<Record<string, JsonValue>>> {
  const contributions = await Promise.all(
    parts.flatMap((part) =>
      part.readSnapshotMetadata === undefined ? [] : [part.readSnapshotMetadata(dial)],
    ),
  );

  const entries = new Map<string, JsonValue>();

  for (const contribution of contributions) {
    for (const [name, value] of Object.entries(contribution)) {
      invariant(!entries.has(name), `Duplicate snapshot metadata field: ${name}`);

      entries.set(name, value);
    }
  }

  return Object.fromEntries(entries);
}
