import { expect, test } from 'bun:test';
import { NewTokenSchema } from './new-token-schema';

test.each([
  ['grants', { name: 'ci', grants: [{ scope: 'exec', on: { projects: ['shop'] } }] }, true],
  ['scope alone', { name: 'ci', scope: 'exec' }, true],
  ['scope and imps', { name: 'ci', scope: 'exec', imps: ['ci-*'] }, true],
  ['neither form', { name: 'ci' }, false],
  ['imps alone', { name: 'ci', imps: ['ci-*'] }, false],
  [
    'grants and scope',
    { name: 'ci', grants: [{ scope: 'exec', on: 'all' }], scope: 'exec' },
    false,
  ],
  [
    'grants and imps',
    { name: 'ci', grants: [{ scope: 'exec', on: 'all' }], imps: ['ci-*'] },
    false,
  ],
  ['no grants in the list', { name: 'ci', grants: [] }, false],
  [
    '33 grants',
    { name: 'ci', grants: Array.from({ length: 33 }, () => ({ scope: 'read', on: 'all' })) },
    false,
  ],
  [
    '32 grants',
    { name: 'ci', grants: Array.from({ length: 32 }, () => ({ scope: 'read', on: 'all' })) },
    true,
  ],
])('#NewTokenSchema parses %s with success %p', (_label, value, success) => {
  expect(NewTokenSchema.safeParse(value).success).toBe(success);
});

test('#NewTokenSchema names both forms when it refuses a mix', () => {
  const result = NewTokenSchema.safeParse({
    name: 'ci',
    grants: [{ scope: 'exec', on: 'all' }],
    scope: 'exec',
  });

  expect(result.error?.issues).toPartiallyContain({
    path: [],
    message: 'must set grants, or scope with optional imps, and not both forms',
  });
});

test.each([
  ['projects', { projects: Array.from({ length: 33 }, () => '-') }],
  ['names', { names: Array.from({ length: 33 }, () => 'dev') }],
  ['owners', { owners: Array.from({ length: 33 }, () => ({ iss: 'host:a', sub: 'token:one' })) }],
])('#NewTokenSchema refuses a grant with 33 %s', (_list, on) => {
  expect(NewTokenSchema.safeParse({ name: 'ci', grants: [{ scope: 'read', on }] }).success).toBe(
    false,
  );
});

test('#NewTokenSchema accepts a grant with 32 names', () => {
  const on = { names: Array.from({ length: 32 }, () => 'dev') };

  expect(NewTokenSchema.safeParse({ name: 'ci', grants: [{ scope: 'read', on }] }).success).toBe(
    true,
  );
});
