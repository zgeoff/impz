import { ImpIDSchema } from '@impz/api';
import { isRecord, toTagged } from '@zgeoff/std';
import * as z from 'zod';
import { SavedMemoryNotesSchema } from '../../platform/saved-memory-notes-schema';
import type { ImpID, Json } from '../tables/types';

export function readFileMetadata(text: string | null, storedOrigin: string | null) {
  const raw: unknown = text === null ? null : JSON.parse(text);
  const fields = isRecord(raw) ? raw : {};
  const untrusted = fields['identity'];
  const identity = z.object({ origin: ImpIDSchema, wasPending: z.boolean() }).safeParse(untrusted);
  const diskBytes = z.int().nonnegative().safeParse(fields['diskBytes']);
  const notes = SavedMemoryNotesSchema.safeParse(fields['memory']);
  const memory = notes.data ?? null;
  const trusted = identity.success && identity.data.origin === storedOrigin;

  return {
    origin: trusted ? toTagged<ImpID>(identity.data.origin) : null,
    wasPending: trusted && identity.data.wasPending,
    memory,
    diskBytes: diskBytes.data ?? null,
    systemDriveDigest: memory?.systemDrive.replace(/^sha256:/v, '') ?? null,
  } satisfies {
    origin: ImpID | null;
    wasPending: boolean;
    memory: Json;
    diskBytes: number | null;
    systemDriveDigest: string | null;
  };
}

export function buildFileMetadata(
  memory: Json,
  identity: { readonly origin: string; readonly wasPending: boolean } | null,
  diskBytes: number | null,
): Json {
  if (identity === null && memory === null && diskBytes === null) {
    return null;
  }

  return {
    ...(diskBytes === null ? {} : { diskBytes }),
    ...(identity === null ? {} : { identity }),
    ...(memory === null ? {} : { memory }),
  };
}
