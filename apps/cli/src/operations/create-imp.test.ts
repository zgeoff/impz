import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { systemClock } from '@zgeoff/std';
import { readProcessIO } from '../cli/command-io';
import { makeLostAnswerFetch } from '../test-utils/make-lost-answer-fetch';
import { startImpdHost } from '../test-utils/start-impd-host';
import { createImp } from './create-imp';

test('it makes one imp when the answer to its create is lost', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  await box.createTestImage('base');

  const reset = Object.assign(new TypeError('socket closed'), { code: 'ECONNRESET' });

  const client = createImpClient({
    url: 'http://impd.test',
    token: box.rootToken,
    fetch: makeLostAnswerFetch(box.sendRequest, '/rpc/imps/create', reset),
  });

  const created = await createImp(client, readProcessIO(systemClock), {
    input: { image: 'base' },
    host: null,
  });

  const imps = await box.client.imps.list();

  expect(imps.map((imp) => [imp.id, imp.state])).toStrictEqual([[created.id, 'running']]);
});
