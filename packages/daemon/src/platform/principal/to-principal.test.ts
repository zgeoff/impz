import { expect, test } from 'bun:test';
import { buildMockCaller } from '../../test-utils/identity/build-mock-caller';
import { toPrincipal } from './to-principal';

test('#toPrincipal turns a scoped token caller into a principal with one legacy grant', () => {
  const caller = buildMockCaller({
    kind: 'token',
    name: 'ci',
    scope: 'exec',
    imps: ['dev-*'],
    grantable: [{ name: 'npm', generation: 'g1' }],
    imageRefPrefix: 'ghcr.io/org/',
    tokenId: 't1',
    principal: 'token:t1',
    expiresAt: 5000,
  });

  expect(toPrincipal(caller, 'h1')).toStrictEqual({
    id: { iss: 'host:h1', sub: 'token:t1' },
    kind: 'token',
    display: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'npm', generation: 'g1' }],
    imageRefPrefix: 'ghcr.io/org/',
    credentialId: 't1',
    revokedBy: ['t1'],
    expiresAt: 5000,
    impId: null,
    canOwn: true,
  });
});

test('#toPrincipal names a caller with no principal string by its kind and name, and lets it own nothing', () => {
  const caller = buildMockCaller({
    kind: 'ssh',
    name: 'laptop',
    principal: null,
    tokenId: null,
    grantId: 'g7',
  });

  expect(toPrincipal(caller, 'h1')).toMatchObject({
    id: { iss: 'host:h1', sub: 'ssh:laptop' },
    credentialId: 'g7',
    revokedBy: ['g7'],
    canOwn: false,
  });
});
