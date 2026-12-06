import { expect, test } from 'bun:test';
import { ImpRefInputSchema } from './imp-ref-input-schema';

test.each([['web'], ['shop/pr-142'], ['0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b']])(
  '#ImpRefInputSchema accepts %s in the name field',
  (name) => {
    const result = ImpRefInputSchema.safeParse({ name });

    expect(result.data).toStrictEqual({ name });
  },
);

test.each([['Web'], ['shop/ab'], ['a/b/c'], ['']])(
  '#ImpRefInputSchema rejects %p in the name field',
  (name) => {
    const result = ImpRefInputSchema.safeParse({ name });

    expect(result.success).toBe(false);
  },
);
