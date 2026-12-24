import { expect, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { systemClock } from '@zgeoff/std';
import { readProcessIO } from '../cli/command-io';
import { waitWithProgress } from './wait-with-progress';

test('it names the host in the command that goes on with the wait', async () => {
  const errors: string[] = [];

  const io = {
    ...readProcessIO(systemClock),
    printError: (line: string) => {
      errors.push(line);
    },
  };

  const client = createImpClient({
    url: 'http://impd.test',
    fetch: () => Promise.reject(new TypeError('socket closed')),
  });

  const waiting = waitWithProgress(client, io, { id: 'op-1', host: 'attic' });

  await expect(waiting).rejects.toThrow('socket closed');

  expect(errors).toStrictEqual([
    'impz: the wait ended but the work goes on; run impz --host attic operations wait op-1',
  ]);
});
