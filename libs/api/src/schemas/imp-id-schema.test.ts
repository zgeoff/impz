import { expect, test } from 'bun:test';
import { ImpIDSchema } from './imp-id-schema';

test('#ImpIDSchema accepts an imp ID', () => {
  const result = ImpIDSchema.safeParse('0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');

  expect(result.success).toBe(true);
});

test.each([['web'], ['shop/pr-142'], ['']])('#ImpIDSchema rejects %p', (text) => {
  const result = ImpIDSchema.safeParse(text);

  expect(result.success).toBe(false);
});
