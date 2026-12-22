import { expect, test } from 'bun:test';
import { instance } from './instance';
import { killImpd } from './kill-impd';

function setupTest(pids: readonly (string | null)[], isReady = true) {
  const kills: string[] = [];
  const reads = { count: 0 };

  return {
    kills,
    deps: {
      readPid: () => {
        const pid = pids[Math.min(reads.count, pids.length - 1)] ?? null;

        reads.count += 1;

        return Promise.resolve(pid);
      },
      runKill: (_target: unknown, pid: string) => {
        kills.push(pid);

        return Promise.resolve();
      },
      checkReady: () => Promise.resolve(isReady),
    },
  };
}

test('#killImpd kills the impd it found and resolves once another impd is ready', async () => {
  const ctx = setupTest(['10', '10', '11']);

  await killImpd(instance, ctx.deps);

  expect(ctx.kills).toStrictEqual(['10']);
});

test('#killImpd rejects when no impd runs', async () => {
  const ctx = setupTest([null]);

  await expect(killImpd(instance, ctx.deps)).rejects.toThrow('no impd runs in');
});
