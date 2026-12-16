import { expect, test } from 'bun:test';
import { ScopeSchema } from './scope-schema';

test.each(['read', 'exec', 'manage'])('#ScopeSchema accepts the scope %s', (scope) => {
  expect(ScopeSchema.safeParse(scope).data).toBe(scope);
});

test('#ScopeSchema rejects a scope outside the list', () => {
  const result = ScopeSchema.safeParse('admin');

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});
