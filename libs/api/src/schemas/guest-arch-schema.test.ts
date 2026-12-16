import { expect, test } from 'bun:test';
import { GuestArchSchema } from './guest-arch-schema';

test.each(['x86_64', 'arm64'])('#GuestArchSchema accepts %s', (input) => {
  expect(GuestArchSchema.safeParse(input).data).toBe(input);
});

test.each(['amd64', 'aarch64', 'riscv64'])('#GuestArchSchema rejects %s', (input) => {
  const result = GuestArchSchema.safeParse(input);

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});
