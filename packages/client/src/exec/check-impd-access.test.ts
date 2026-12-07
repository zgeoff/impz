import { expect, onTestFinished, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import { createRpcClient } from '../connection/create-rpc-client';
import { createImpClient } from '../create-imp-client';
import { checkImpdAccess } from './check-impd-access';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = 'root-token';

  const harness = await startTestImpd(stack, { rootToken });

  network.use(http.all('http://impd.test/*', (info) => harness.impd.api.app.handle(info.request)));

  return { url: 'http://impd.test', rootToken };
}

test('it reports an impd that takes the token as reachable', async () => {
  const ctx = await setupTest();
  const access = await checkImpdAccess(createRpcClient({ url: ctx.url, token: ctx.rootToken }));

  expect(access).toBe('reachable');
});

test('it reports an impd that rejects the token as unauthorized', async () => {
  const ctx = await setupTest();
  const access = await checkImpdAccess(createRpcClient({ url: ctx.url, token: 'wrong' }));

  expect(access).toBe('unauthorized');
});

test('it reports the plain 401 that impd answers outside oRPC as unauthorized, through the imp client', async () => {
  network.use(
    http.post('http://impd.test/rpc/system/features', () =>
      HttpResponse.json({ error: 'unauthorized' }, { status: 401 }),
    ),
  );

  const client = createImpClient({ url: 'http://impd.test', token: 'wrong' });

  const access = await checkImpdAccess(client);

  expect(access).toBe('unauthorized');
});

test('it reports an older impd that has no system.features as reachable', async () => {
  // oRPC's router answers a procedure it does not know with NOT_FOUND.
  network.use(
    http.post('http://impd.test/rpc/system/features', () =>
      HttpResponse.json(
        { json: { defined: false, code: 'NOT_FOUND', message: 'Not found' } },
        { status: 404 },
      ),
    ),
  );

  const access = await checkImpdAccess(
    createRpcClient({ url: 'http://impd.test', token: 'root-token' }),
  );

  expect(access).toBe('reachable');
});

test('it reports an impd it cannot reach as unreachable', async () => {
  const port = claimFreePorts(1).take();

  const access = await checkImpdAccess(
    createRpcClient({ url: `http://127.0.0.1:${String(port)}`, token: 'root-token' }),
  );

  expect(access).toBe('unreachable');
});
