import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { buildMockImpAttributes } from '../../test-utils/services/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { createCallerChecks } from './create-caller-checks';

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

test('#readCaller gives a token caller the grants that its token holds in the transaction', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  await writeTokenRecord(ctx.db, token, []);

  const principal = buildMockPrincipal({
    kind: 'token',
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const checks = createCallerChecks({
    readCredential: ctx.impd.apiParts.readCredential,
    now: ctx.now,
  });

  const seen = await ctx.impd.tableCore.transact(async (trx) => {
    const live = await checks.readCaller({ principal, ended: new AbortController().signal }, trx);

    invariant(!isRefused(live));

    const access = live.caller.access;

    return {
      dev: access.decideImp(buildMockImpAttributes({ name: 'dev-a' }), 'read', live.nowMs),
      prod: access.decideImp(buildMockImpAttributes({ name: 'prod' }), 'read', live.nowMs),
      isHostManager: access.isHostManager(live.nowMs),
    };
  });

  expect(seen).toStrictEqual({
    dev: null,
    prod: expect.objectContaining({ kind: 'refused', code: 'FORBIDDEN' }),
    isHostManager: false,
  });
});

test('#readCaller refuses a caller whose token is gone', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({
    kind: 'token',
    credentialId: 'gone',
    revokedBy: ['gone'],
  });

  const checks = createCallerChecks({
    readCredential: ctx.impd.apiParts.readCredential,
    now: ctx.now,
  });

  const read = await ctx.impd.tableCore.transact((trx) =>
    checks.readCaller({ principal, ended: new AbortController().signal }, trx),
  );

  expect(read).toMatchObject({ kind: 'refused', code: 'UNAUTHORIZED' });
});
