import { expect, mock, test } from 'bun:test';
import type { runCommand } from '@impz/process-bun';
import { runConntrackFlush, runForwardRulesList, runPairFlush } from './run-forward-rules-list';

test('#runForwardRulesList runs iptables -S FORWARD', async () => {
  const run = mock<typeof runCommand>(() =>
    Promise.resolve({ exitCode: 0, stdout: '-P FORWARD ACCEPT\n', stderr: '' }),
  );

  await runForwardRulesList(run);

  expect(run).toHaveBeenCalledExactlyOnceWith(['iptables', '-S', 'FORWARD']);
});

test('#runForwardRulesList reads the FORWARD chain as iptables prints it', async () => {
  const rules = await runForwardRulesList(() =>
    Promise.resolve({ exitCode: 0, stdout: '-P FORWARD ACCEPT\n', stderr: '' }),
  );

  expect(rules).toBe('-P FORWARD ACCEPT\n');
});

test('#runForwardRulesList rejects with the exit code and what iptables said', async () => {
  const rules = runForwardRulesList(() =>
    Promise.resolve({ exitCode: 4, stdout: '', stderr: 'iptables: Permission denied.\n' }),
  );

  await expect(rules).rejects.toThrow(
    new Error('iptables -S FORWARD exited 4: iptables: Permission denied.'),
  );
});

test('#runPairFlush deletes the flows of a pair in both directions', async () => {
  const run = mock<typeof runCommand>(() =>
    Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  );

  await runPairFlush('10.66.0.2', '10.66.0.6', run);

  expect(run.mock.calls).toStrictEqual([
    [['conntrack', '-D', '-s', '10.66.0.2', '-d', '10.66.0.6']],
    [['conntrack', '-D', '-s', '10.66.0.6', '-d', '10.66.0.2']],
  ]);
});

test('#runPairFlush takes a direction with no flows as done, and goes on to the other', async () => {
  const run = mock<typeof runCommand>(() =>
    Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted.\n',
    }),
  );

  await runPairFlush('10.66.0.2', '10.66.0.6', run);

  expect(run.mock.calls).toStrictEqual([
    [['conntrack', '-D', '-s', '10.66.0.2', '-d', '10.66.0.6']],
    [['conntrack', '-D', '-s', '10.66.0.6', '-d', '10.66.0.2']],
  ]);
});

test('#runPairFlush rejects with the direction that failed', async () => {
  const flush = runPairFlush('10.66.0.2', '10.66.0.6', () =>
    Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Operation not permitted\n' }),
  );

  await expect(flush).rejects.toThrow(
    new Error('conntrack -D -s 10.66.0.2 -d 10.66.0.6 exited 1: Operation not permitted'),
  );
});

test('#runConntrackFlush deletes the flows from the guest', async () => {
  const run = mock<typeof runCommand>(() =>
    Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  );

  await runConntrackFlush('10.66.0.2', run);

  expect(run).toHaveBeenCalledExactlyOnceWith(['conntrack', '-D', '-s', '10.66.0.2']);
});

test('#runConntrackFlush names the IPv6 family for an IPv6 guest address', async () => {
  const run = mock<typeof runCommand>(() =>
    Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  );

  await runConntrackFlush('fd12:3456:789a::a42:6', run);

  expect(run).toHaveBeenCalledExactlyOnceWith([
    'conntrack',
    '-D',
    '-f',
    'ipv6',
    '-s',
    'fd12:3456:789a::a42:6',
  ]);
});

test('#runConntrackFlush takes a guest with no flows as done', async () => {
  const flush = runConntrackFlush('10.66.0.2', () =>
    Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted.\n',
    }),
  );

  await expect(flush).resolves.toBeUndefined();
});

test('#runConntrackFlush rejects with the exit code and what conntrack said', async () => {
  const flush = runConntrackFlush('10.66.0.2', () =>
    Promise.resolve({ exitCode: 2, stdout: '', stderr: 'conntrack: command not found\n' }),
  );

  await expect(flush).rejects.toThrow(
    new Error('conntrack -D -s 10.66.0.2 exited 2: conntrack: command not found'),
  );
});
