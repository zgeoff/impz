import { expect, test } from 'bun:test';
import { MoveOpenReplySchema, MoveOpenSchema } from './move-offer-schema';

test('#MoveOpenSchema refuses an open call that offers no form of the disk', () => {
  const parsed = MoveOpenSchema.safeParse({
    name: 'web',
    project: null,
    bytes: 4096,
    diskBytes: 8192,
  });

  expect(parsed.success).toBeFalse();
});

test('#MoveOpenReplySchema refuses a reply that names no form of the disk', () => {
  const parsed = MoveOpenReplySchema.safeParse({
    ticket: 'tk-1.secret',
    firstReadByMs: 1000,
    needsSystemDrive: false,
  });

  expect(parsed.success).toBeFalse();
});
