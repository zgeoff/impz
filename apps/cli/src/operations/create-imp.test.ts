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
    expose: null,
  });

  const imps = await box.client.imps.list();

  expect(imps.map((imp) => [imp.id, imp.state])).toStrictEqual([[created.id, 'running']]);
});

test('it names the expose command still to run when the wait for an exposed imp ends', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  await box.createTestImage('base');

  const errors: string[] = [];

  const io = {
    ...readProcessIO(systemClock),
    printError: (line: string) => {
      errors.push(line);
    },
  };

  const client = createImpClient({
    url: 'http://impd.test',
    token: box.rootToken,
    fetch: (request) =>
      new URL(request.url).pathname === '/rpc/imps/create'
        ? box.sendRequest(request)
        : Promise.reject(new TypeError('socket closed')),
  });

  const creating = createImp(client, io, {
    input: { name: 'dev', image: 'base' },
    host: null,
    expose: { auth: 'basic', user: 'ann' },
  });

  await expect(creating).rejects.toThrow('socket closed');

  expect(errors).toStrictEqual([
    expect.stringMatching(
      /^impz: the wait ended but the work goes on; run impz operations wait \S+, then impz expose \S+ --auth basic --user ann$/v,
    ),
  ]);
});
