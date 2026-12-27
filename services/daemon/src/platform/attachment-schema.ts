import * as z from 'zod';

export const AttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('netns'),
    netns: z.string(),
    tap: z.string(),
    hostIf: z.string(),
  }),
  z.strictObject({ kind: z.literal('host-tap'), tap: z.string() }),
  z.strictObject({ kind: z.literal('datagram'), slot: z.number(), attachSocket: z.string() }),
]);
