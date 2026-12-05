import { expect, test } from 'bun:test';
import { IdentitySchema } from './identity-schema';

test('#IdentitySchema accepts a tailnet identity', () => {
  const payload = {
    kind: 'tailnet',
    name: 'dev@example.com',
    scope: 'manage',
    imps: null,
    grantable: ['github-token'],
    imageRefPrefix: null,
  } as const;

  const result = IdentitySchema.safeParse(payload);

  expect(result.data).toStrictEqual(payload);
});

test('#IdentitySchema defaults grantable and the image ref prefix to none', () => {
  const result = IdentitySchema.safeParse({
    kind: 'token',
    name: 'ci',
    scope: 'read',
    imps: ['ci-*'],
  });

  expect(result.data).toStrictEqual({
    kind: 'token',
    name: 'ci',
    scope: 'read',
    imps: ['ci-*'],
    grantable: [],
    imageRefPrefix: null,
  });
});

test('#IdentitySchema rejects a kind outside the actors', () => {
  const result = IdentitySchema.safeParse({
    kind: 'robot',
    name: 'ci',
    scope: 'read',
    imps: ['ci-*'],
    grantable: [],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['kind'], code: 'invalid_value' });
});

test('#IdentitySchema rejects a scope outside the list', () => {
  const result = IdentitySchema.safeParse({
    kind: 'token',
    name: 'ci',
    scope: 'admin',
    imps: ['ci-*'],
    grantable: [],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['scope'], code: 'invalid_value' });
});

test('#IdentitySchema rejects an imp pattern that is not a pattern', () => {
  const result = IdentitySchema.safeParse({
    kind: 'token',
    name: 'ci',
    scope: 'read',
    imps: ['CI-*'],
    grantable: [],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['imps', 0], code: 'invalid_format' });
});

test('#IdentitySchema rejects a grantable name that is not a secret name', () => {
  const result = IdentitySchema.safeParse({
    kind: 'token',
    name: 'ci',
    scope: 'read',
    imps: ['ci-*'],
    grantable: ['GitHub'],
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['grantable', 0],
    code: 'invalid_format',
  });
});

test('#IdentitySchema accepts grants', () => {
  const result = IdentitySchema.safeParse({
    kind: 'token',
    name: 'ci',
    scope: 'manage',
    imps: ['dev-*'],
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(result.success).toBe(true);
  expect(result.data?.grants).toStrictEqual([{ scope: 'manage', on: { names: ['dev-*'] } }]);
});

test('#IdentitySchema leaves grants missing for an impd from before grants', () => {
  const result = IdentitySchema.safeParse({ kind: 'token', name: 'ci', scope: 'read', imps: null });

  expect(result.success).toBe(true);
  expect(result.data?.grants).toBeUndefined();
});
