import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import {
  createImpdBackground,
  createWriteWork,
  stopBackground,
  stopOperations,
} from './create-write-work';

test('it logs work that rejects instead of leaving the rejection unhandled', async () => {
  const logs = captureImpdLogs();
  const writeWork = createWriteWork();

  writeWork.run('sync the names', () =>
    Promise.reject(new Error('driver has already been destroyed')),
  );

  await writeWork.stop(1000);

  expect(logs).toStrictEqual([
    'WARNING impd.events could not follow a database write: driver has already been destroyed',
  ]);
});

test('#createImpdBackground warns of a failure with the label of its work', async () => {
  const logs = captureImpdLogs();
  const background = createImpdBackground();

  background.run('water the seedlings', () => Promise.reject(new Error('the hose split')));

  await background.stop(1000);

  expect(logs).toStrictEqual([
    'WARNING impd.background water the seedlings failed: the hose split',
  ]);
});

test('#stopBackground warns of the work that its wait leaves unfinished', async () => {
  const logs = captureImpdLogs();

  await stopBackground(
    {
      stop: () => Promise.resolve({ unfinished: ['water the seedlings', 'turn the compost'] }),
    },
    1000,
  );

  expect(logs).toStrictEqual([
    'WARNING impd.stop going on with work unfinished: water the seedlings, turn the compost',
  ]);
});

test('#stopOperations names the background work left unfinished while an operation never stops', async () => {
  const logs = captureImpdLogs();
  const background = createImpdBackground();

  background.run('water the seedlings', () => new Promise(() => {}));

  const stopping = stopOperations({ stop: () => new Promise(() => {}) }, background, {
    operationsMs: 1,
    backgroundMs: 1,
  });

  await waitFor(() => {
    expect(logs).toStrictEqual([
      'WARNING impd.stop going on with work unfinished: water the seedlings',
    ]);
  });

  expect(Bun.peek.status(stopping)).toBe('pending');
});

test('#stopOperations runs the background work that an operation starts while it stops', async () => {
  const logs = captureImpdLogs();
  const background = createImpdBackground();
  const water = mock(() => {});

  const operations = {
    stop: () => {
      background.run('water the seedlings', water);

      return Promise.resolve();
    },
  };

  await stopOperations(operations, background, { operationsMs: 1000, backgroundMs: 1000 });

  expect(water).toHaveBeenCalledOnce();
  expect(logs).toStrictEqual([]);
});
