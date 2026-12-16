import { expect, test } from 'bun:test';
import { FallbackSchema, UnusableMemorySchema } from './fallback-schema';
import { ImpEventDetailSchema } from './imp-event-schema';

test.each([
  { code: 'none' },
  { code: 'incompatible', part: 'ipv6Prefix', was: 'fd00:1::/64', now: 'off' },
  { code: 'no-room', detail: 'not enough RAM' },
  { code: 'load-failed', detail: 'wake failed', isOomKill: true },
  { code: 'wrong-guest', detail: 'the agent answered as 0.1.0, not 0.0.1' },
])('#UnusableMemorySchema accepts the code of $code', (reason) => {
  expect(UnusableMemorySchema.safeParse(reason).data).toStrictEqual(reason);
});

test('#UnusableMemorySchema refuses an incompatible reason for a part the identity lacks', () => {
  expect(
    UnusableMemorySchema.safeParse({ code: 'incompatible', part: 'colour', was: 'a', now: 'b' })
      .success,
  ).toBeFalse();
});

test('#ImpEventDetailSchema carries the fallback of a wake', () => {
  const detail = {
    fallback: FallbackSchema.parse({
      reason: { code: 'none' },
      atMs: 1_700_000_000_000,
      isMemoryKept: false,
    }),
  };

  expect(ImpEventDetailSchema.parse(detail)).toStrictEqual(detail);
});
