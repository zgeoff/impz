import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { toRefusalError } from '../../api/to-refusal-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildStubHostCall } from '../../test-utils/identity/build-stub-host-call';
import { createTestAccess } from '../../test-utils/identity/create-test-access';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createRevocations } from './auth/revocations';

test('#buildCall refuses a caller whose credential was removed while the read of it failed', async () => {
  const database = await createTestDatabase();

  const revocations = createRevocations();
  const access = createTestAccess({ db: database.db, revocations });
  const principal = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const call = access.buildCall(
    {
      procedure: 'tokens.list',
      meta: { access: { on: 'host', scope: 'manage' } },
      principal,
      input: {},
      resolved: {},
      readLive: () => {
        revocations.revoke('gone');

        return Promise.reject(new Error('database is locked'));
      },
      toError: toRefusalError,
      recordImp: () => {},
      recordDetail: () => {},
    },
    buildStubHostCall(principal),
  );

  invariant('readCaller' in call, 'Expected the call of a host-wide procedure.');

  await expect(call.readCaller()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});
