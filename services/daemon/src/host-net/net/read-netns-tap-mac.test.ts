import { expect, test } from 'bun:test';
import { readNetnsTapMac } from './read-netns-tap-mac';

test('#readNetnsTapMac reads the MAC of the tap with ip in the namespace', async () => {
  const calls: (readonly string[])[] = [];

  const mac = await readNetnsTapMac('imp-dev-1', 'tap0', (argv) => {
    calls.push(argv);

    return Promise.resolve({
      exitCode: 0,
      stdout: '[{"ifname":"tap0","address":"06:00:0a:00:00:01"}]',
      stderr: '',
    });
  });

  expect(mac).toBe('06:00:0a:00:00:01');
  expect(calls).toStrictEqual([['ip', '-n', 'imp-dev-1', '-j', 'link', 'show', 'tap0']]);
});

test('#readNetnsTapMac answers null when the namespace is gone', async () => {
  const mac = await readNetnsTapMac('imp-dev-1', 'tap0', () =>
    Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Cannot open network namespace' }),
  );

  expect(mac).toBeNull();
});
