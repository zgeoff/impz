import { expect, test } from 'bun:test';
import { buildMockAuthenticated } from './build-mock-authenticated';

test('it builds a principal from the same token as its caller', () => {
  const authenticated = buildMockAuthenticated({ tokenId: 't1', principal: 'token:t1' });

  expect(authenticated.principal).toMatchObject({
    id: { iss: 'host:test', sub: 'token:t1' },
    credentialId: 't1',
    revokedBy: ['t1'],
  });

  expect(authenticated.caller.tokenId).toBe('t1');
});
