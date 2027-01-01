import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpID } from '../../core/tables/types';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { createCallerChecks } from './create-caller-checks';
import { writeTokenRecord } from './storage/list-token-records';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, { rootToken: 'root-token' });
}

test('#checkImp judges an OAuth caller by its own grants, whatever its approving token may do', async () => {
  const ctx = await setupTest();

  const core = ctx.impd.tableCore;

  await ctx.createTestImage('base');

  const inside = await ctx.imps.createImp({ name: 'dev-a', start: false });
  const outside = await ctx.imps.createImp({ name: 'prod', start: false });

  const approver = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, approver, []);

  const principal = buildMockPrincipal({
    kind: 'oauth',
    credentialId: 'grant-1',
    revokedBy: ['grant-1', approver.id],
    ownCredential: { id: 'grant-1', readLive: () => Promise.resolve(true) },
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
  });

  const checks = createCallerChecks({
    readCredential: ctx.impd.apiParts.readCredential,
    now: ctx.now,
  });

  const check = checks.checkImp(
    { principal, ended: new AbortController().signal },
    { scope: 'exec' },
  );

  const checkStored = (id: string) =>
    core.transact(async (trx) => {
      const imp = await core.imps.readImp(toTagged<ImpID>(id), trx);

      invariant(imp);

      return check(trx, imp);
    });

  const answers = [await checkStored(inside.id), await checkStored(outside.id)];

  expect(answers).toMatchObject([null, { kind: 'refused', code: 'NOT_FOUND' }]);
});
