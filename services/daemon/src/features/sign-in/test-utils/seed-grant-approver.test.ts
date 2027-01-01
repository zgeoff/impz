import { expect, onTestFinished, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildOAuthDeps } from '../../../impd/build-oauth-deps';
import { createRevocations } from '../../../services/access/auth/revocations';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { createImpdMcpAuth } from '../oauth/create-impd-mcp-auth';
import { seedGrantApprover } from './seed-grant-approver';
import { seedOAuthGrant } from './seed-oauth-grant';

test('it names another approver on the grant alone', async () => {
  const database = await createTestDatabase();

  const oauth = await createImpdMcpAuth({
    ...buildOAuthDeps(database.db),
    hostId: 'test',
    tokens: { findById: () => null },
    revocations: createRevocations(),
    config: { origin: 'https://imp.example', host: 'imp.example', port: 7171, serviceFiles: null },
    now: Date.now,
  });

  onTestFinished(() => oauth.admin.close());
  invariant(oauth.server);

  const grant = await seedOAuthGrant(oauth.server, { scope: 'read', imps: ['*'] });
  const other = await seedOAuthGrant(oauth.server, { scope: 'read', imps: ['*'] });

  await seedGrantApprover(database.db, grant.grantID, 'somebody');

  const rows = await database.db.selectFrom('user').select(['id', 'approvedBy']).execute();

  expect(rows).toIncludeSameMembers([
    { id: grant.grantID, approvedBy: 'somebody' },
    { id: other.grantID, approvedBy: 'passkey' },
  ]);
});
