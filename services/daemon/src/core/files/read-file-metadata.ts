import { ImpIDSchema } from '@impz/api';
import { isRecord, toTagged } from '@zgeoff/std';
import * as z from 'zod';
import { GuestLinkSchema } from '../../platform/guest-link-schema';
import type { ImpID, Json } from '../tables/types';

export const MemoryNotesSchema = z.strictObject({
  version: z.literal(1),
  host: z.record(z.string(), z.json()),
  guestLink: GuestLinkSchema.nullable(),
  systemDrive: z.string().regex(/^(?:sha256:)?[a-f\d]{64}$/v),
  diskPath: z.string().startsWith('/'),
  pages: z.enum(['host', 'huge']),
  ramMib: z.int().nonnegative(),
  pluggedMib: z.int().nonnegative().nullable(),
});

export function readFileMetadata(text: string | null, storedOrigin: string | null) {
  const raw: unknown = text === null ? null : JSON.parse(text);
  const fields = isRecord(raw) ? raw : {};
  const untrusted = fields['identity'];
  const identity = z.object({ origin: ImpIDSchema, wasPending: z.boolean() }).safeParse(untrusted);
  const diskBytes = z.int().nonnegative().safeParse(fields['diskBytes']);
  const notes = MemoryNotesSchema.safeParse(fields['memory']);
  const memory = notes.data ?? null;
  const trusted = identity.success && identity.data.origin === storedOrigin;

  return {
    origin: trusted ? toTagged<ImpID>(identity.data.origin) : null,
    wasPending: trusted && identity.data.wasPending,
    memory,
    diskBytes: diskBytes.data ?? 0,
    systemDriveDigest: memory?.systemDrive.replace(/^sha256:/v, '') ?? null,
  } satisfies {
    origin: ImpID | null;
    wasPending: boolean;
    memory: Json;
    diskBytes: number;
    systemDriveDigest: string | null;
  };
}
