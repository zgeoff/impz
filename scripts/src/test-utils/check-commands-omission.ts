import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import invariant from 'tiny-invariant';
import { loadOmittedBuild } from './load-omitted-build';

const [fixture, ...paths] = process.argv.slice(2);

invariant(fixture !== undefined && paths.length > 0);
loadOmittedBuild(fixture, 'commands');

const api = await import('@impz/api');
const sdk = await import('@impz/client');
const readyImp = await import('@impz/testing/stand-in/create-ready-imp');
const testing = await import('@impz/testing/stand-in/start-test-impd');

await using stack = new AsyncDisposableStack();

const rootToken = 'test-omitted-commands';

const harness = await testing.startTestImpd(stack, { rootToken });

await harness.createTestImage('base');
await readyImp.createReadyImp(harness.client, { name: 'box' });

const headers = { authorization: `Bearer ${rootToken}`, 'content-type': 'application/json' };
const client = sdk.createImpClient({ url: harness.url, token: rootToken });

assert.equal(Object.hasOwn(client, 'exec'), false);
assert.equal(Object.hasOwn(client, 'files'), false);

await assert.rejects(client.openExec('box', ['true']), {
  name: 'UnknownProcedureError',
  procedure: 'exec.ticket',
});

for (const path of paths) {
  const url = new URL(`/rpc/${path.replaceAll('.', '/')}`, harness.url);

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ json: { name: 'box', path: 'notes', content: 'draft' } }),
  });

  assert.equal(response.status, 404, path);
  assert.doesNotMatch(response.headers.get('content-type') ?? '', /application\/json/u, path);

  const body = await response.text();

  assert.equal(body, 'not found', path);
}

const url = new URL(api.EXEC_PATH, harness.url);

const status = await new Promise<number | undefined>((resolve, reject) => {
  const upgrade = request(
    url,
    {
      headers: {
        authorization: headers.authorization,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    },
    (response) => {
      response.resume();

      resolve(response.statusCode);
    },
  );

  upgrade.once('upgrade', (response, socket) => {
    socket.destroy();

    resolve(response.statusCode);
  });

  upgrade.once('error', reject);
  upgrade.end();
});

assert.equal(status, 404, api.EXEC_PATH);
