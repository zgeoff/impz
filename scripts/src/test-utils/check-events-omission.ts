import assert from 'node:assert/strict';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { loadOmittedBuild } from './load-omitted-build';

const [fixture, ...paths] = process.argv.slice(2);

invariant(fixture !== undefined && paths.length > 0);
loadOmittedBuild(fixture, 'events-and-operations');

const sdk = await import('@impz/client');
const testing = await import('@impz/testing/stand-in/start-test-impd');

await using stack = new AsyncDisposableStack();

const rootToken = 'test-omitted-events';

const harness = await testing.startTestImpd(stack, { rootToken });

await harness.createTestImage('base');

const client = sdk.createImpClient({ url: harness.url, token: rootToken });

assert.equal(Object.hasOwn(client, 'events'), false);
assert.equal(Object.hasOwn(client, 'operations'), false);

const created = await client.imps.create({ name: 'box', retryKey: 'box-1' });
const retried = await client.imps.create({ name: 'box', retryKey: 'box-1' });

const operationID = created.operationID;

invariant(operationID !== null);

assert.equal(retried.operationID, operationID);

await assert.rejects(sdk.waitForOperation(client, operationID), {
  name: 'UnknownProcedureError',
  procedure: 'operations.wait',
});

await assert.rejects(sdk.watchEvents(client, { onEvent: () => {} }), {
  name: 'UnknownProcedureError',
  procedure: 'events.stream',
});

await waitFor(async () => {
  const ready = await client.imps.get({ name: 'box' });

  assert.equal(ready.state, 'running');
});

await client.imps.sleep({ name: 'box', waitSeconds: 25 });

const slept = await client.imps.get({ name: 'box' });

assert.equal(slept.state, 'sleeping');

await client.imps.wake({ name: 'box', waitSeconds: 25 });

const woken = await client.imps.get({ name: 'box' });

assert.equal(woken.state, 'running');

const sent = JSON.stringify({ json: { id: operationID } });

for (const path of paths) {
  const response = await fetch(new URL(`/rpc/${path.replaceAll('.', '/')}`, harness.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${rootToken}`, 'content-type': 'application/json' },
    body: sent,
  });

  const body = await response.text();

  assert.deepEqual([response.status, body], [404, 'not found'], path);
}
