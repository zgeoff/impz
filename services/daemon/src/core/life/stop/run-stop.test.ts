import { expect, test } from 'bun:test';
import { runStop } from './run-stop';

test('it refuses an asked stop before running the transition or any writes', async () => {
  const calls: string[] = [];

  const write = () => {
    calls.push('write');

    return Promise.resolve();
  };

  const outcome = runStop({
    imp: { id: 'cove', name: 'bay', state: 'running' },
    notice: { to: 'stopped', how: 'asked' },
    parts: [
      {
        name: 'notes',
        hooks: {
          beforeStop: () => Promise.resolve(write),
        },
      },
      { name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } },
    ],
    transition: () => {
      calls.push('stop');

      return Promise.resolve({ id: 'cove', name: 'bay', state: 'stopped' });
    },
    refresh: () => Promise.resolve({ id: 'cove', name: 'bay', state: 'stopped' }),
  });

  await expect(outcome).rejects.toThrow('busy');

  expect(calls).toStrictEqual([]);
});

test('it skips an unused sleep when a part refuses', async () => {
  const imp = { id: 'cove', name: 'bay', state: 'running' };

  const result = await runStop({
    imp,
    notice: { to: 'sleeping', how: 'ifUnused' },
    parts: [{ name: 'jobs', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } }],
    transition: () => Promise.resolve({ ...imp, state: 'sleeping' }),
    refresh: () => Promise.resolve({ ...imp, state: 'sleeping' }),
  });

  expect(result).toBe(imp);
});

test('it ignores an optional refusal by force and writes only after the transition succeeds', async () => {
  const calls: string[] = [];

  const write = () => {
    calls.push('write');

    return Promise.resolve();
  };

  const imp = { id: 'cove', name: 'bay', state: 'running' };

  const result = await runStop({
    imp,
    notice: { to: 'stopped', how: 'forced' },
    parts: [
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
    transition: () => {
      calls.push('stop');

      return Promise.resolve({ ...imp, state: 'stopped' });
    },
    refresh: () => {
      calls.push('refresh');

      return Promise.resolve({ ...imp, state: 'stopped' });
    },
  });

  expect({ calls, state: result.state }).toStrictEqual({
    calls: ['cove forced stopped', 'stop', 'write', 'refresh'],
    state: 'stopped',
  });
});

test('it refuses to stop by force without the required callback', async () => {
  const imp = { id: 'cove', name: 'bay', state: 'running' };
  const stopped = { ...imp, state: 'stopped' };
  const calls: string[] = [];

  const outcome = runStop({
    imp,
    notice: { to: 'stopped', how: 'forced' },
    parts: [
      {
        name: 'notes',
        hooks: { requiredStopRows: 'forced', beforeStop: () => Promise.resolve(null) },
      },
    ],
    transition: () => {
      calls.push('stop');

      return Promise.resolve(stopped);
    },
    refresh: () => Promise.resolve(stopped),
  });

  await expect(outcome).rejects.toThrow('Missing forced stop writes from notes');

  expect(calls).toStrictEqual([]);
});

test('it runs no writes when a sleep gives way to new activity', async () => {
  const imp = { id: 'cove', name: 'bay', state: 'running' };
  const calls: string[] = [];

  const write = () => {
    calls.push('write');

    return Promise.resolve();
  };

  const result = await runStop({
    imp,
    notice: { to: 'sleeping', how: 'ifUnused' },
    parts: [{ name: 'jobs', hooks: { beforeStop: () => Promise.resolve(write) } }],
    transition: () => Promise.resolve(imp),
    refresh: () => Promise.resolve(imp),
  });

  expect({ calls, state: result.state }).toStrictEqual({ calls: [], state: 'running' });
});

test('it preserves the original stop refusal for the caller’s view', async () => {
  const refusal = { kind: 'refused', code: 'DEFERRED', message: 'Still busy' } as const;
  const imp = { id: 'fig', name: 'grove', state: 'running' };

  const outcome = runStop({
    imp,
    notice: { to: 'stopped', how: 'asked' },
    parts: [
      {
        name: 'jobs',
        hookCodes: { stop: ['DEFERRED'] },
        hooks: { beforeStop: () => Promise.resolve(refusal) },
      },
    ],
    transition: () => Promise.resolve({ ...imp, state: 'stopped' }),
    refresh: () => Promise.resolve(imp),
  });

  await expect(outcome).rejects.toMatchObject({ code: 'DEFERRED', refusal });
});

test('it refuses a stop code the part did not declare', async () => {
  const imp = { id: 'fig', name: 'grove', state: 'running' };

  const outcome = runStop({
    imp,
    notice: { to: 'stopped', how: 'asked' },
    parts: [
      {
        name: 'jobs',
        hooks: {
          beforeStop: () =>
            Promise.resolve({ kind: 'refused' as const, code: 'DEFERRED', message: 'Still busy' }),
        },
      },
    ],
    transition: () => Promise.resolve({ ...imp, state: 'stopped' }),
    refresh: () => Promise.resolve(imp),
  });

  await expect(outcome).rejects.toThrow('undeclared stop refusal DEFERRED');
});
