import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { isRefused } from '../../tables/refused';
import { prepareStop } from './prepare-stop';

test('it refuses an asked stop before running any writes', async () => {
  const calls: string[] = [];

  const write = () => {
    calls.push('write');

    return Promise.resolve();
  };

  const outcome = prepareStop(
    { id: 'cove', name: 'bay' },
    [
      {
        name: 'notes',
        hooks: {
          beforeStop: () => Promise.resolve(write),
        },
      },
      { name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } },
    ],
    { to: 'stopped', how: 'asked' },
  );

  await expect(outcome).rejects.toThrow('busy');

  expect(calls).toStrictEqual([]);
});

test('it gives an unused sleep the refusal of the part that objects', async () => {
  const refusal = { kind: 'refused', code: 'WORK_RUNNING', message: 'A job runs in it.' } as const;

  const result = await prepareStop(
    { id: 'fig', name: 'grove' },
    [
      {
        name: 'jobs',
        hookCodes: { stop: ['WORK_RUNNING'] },
        hooks: { beforeStop: () => Promise.resolve(refusal) },
      },
    ],
    { to: 'sleeping', how: 'ifUnused' },
  );

  expect(result).toStrictEqual(refusal);
});

test('it refuses an unused sleep when a part fails, and names the part', async () => {
  const result = await prepareStop(
    { id: 'fig', name: 'grove' },
    [{ name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } }],
    { to: 'sleeping', how: 'ifUnused' },
  );

  expect(result).toStrictEqual({
    kind: 'refused',
    code: 'SLEEP_FAILED',
    message: 'jobs could not agree to the sleep.',
  });
});

test('it can commit an interrupted idle sleep after a hook refuses on recovery', async () => {
  const result = await prepareStop(
    { id: 'fig', name: 'grove' },
    [{ name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } }],
    { to: 'sleeping', how: 'ifUnused', guest: null },
    { stored: { required: [], recovery: true } },
  );

  expect(result).toBeFunction();
});

test('it prepares required writes for a forced stop despite a silent optional hook', async () => {
  const calls: string[] = [];

  const write = () => {
    calls.push('write');

    return Promise.resolve();
  };

  const rows = await prepareStop(
    { id: 'cove', name: 'bay' },
    [
      { name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } },
      {
        name: 'notes',
        hooks: {
          requiredStopRows: 'forced',
          beforeStop: (target, notice) => {
            calls.push([target.id, notice.how, notice.to].join(' '));

            return Promise.resolve(write);
          },
        },
      },
    ],
    { to: 'stopped', how: 'forced' },
  );

  invariant(!isRefused(rows));

  expect(calls).toStrictEqual(['cove forced stopped']);

  await rows((writeRows) => writeRows());

  expect(calls).toStrictEqual(['cove forced stopped', 'write']);
});

test('it refuses to stop by force without the required callback', async () => {
  const outcome = prepareStop(
    { id: 'fig', name: 'grove' },
    [
      {
        name: 'notes',
        hooks: { requiredStopRows: 'forced', beforeStop: () => Promise.resolve(null) },
      },
    ],
    { to: 'stopped', how: 'forced' },
  );

  await expect(outcome).rejects.toThrow('Missing forced stop writes from notes');
});

test('it preserves the original stop refusal for the caller’s view', async () => {
  const refusal = { kind: 'refused', code: 'DEFERRED', message: 'Still busy' } as const;

  const outcome = prepareStop(
    { id: 'fig', name: 'grove' },
    [
      {
        name: 'jobs',
        hookCodes: { stop: ['DEFERRED'] },
        hooks: { beforeStop: () => Promise.resolve(refusal) },
      },
    ],
    { to: 'stopped', how: 'asked' },
  );

  await expect(outcome).rejects.toMatchObject({ code: 'DEFERRED', refusal });
});

test('it refuses a stop code the part did not declare', async () => {
  const outcome = prepareStop(
    { id: 'fig', name: 'grove' },
    [
      {
        name: 'jobs',
        hooks: {
          beforeStop: () =>
            Promise.resolve({ kind: 'refused' as const, code: 'DEFERRED', message: 'Still busy' }),
        },
      },
    ],
    { to: 'stopped', how: 'asked' },
  );

  await expect(outcome).rejects.toThrow('undeclared stop refusal DEFERRED');
});
