import { expect, test } from 'bun:test';
import { buildStubSignInAccess } from './build-stub-sign-in-access';

test('it refuses to make a session', () => {
  const access = buildStubSignInAccess();

  expect(() => access.dashboardSessions.buildSession('root')).toThrow('This test signs nobody in.');
});
