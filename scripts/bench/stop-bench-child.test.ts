import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJsonLines } from './read-json-lines';
import { stopBenchChild } from './stop-bench-child';

function setupTest() {
  const folder = mkdtempSync(join(tmpdir(), 'stop-bench-child-'));

  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  return {
    folder,
    buildFakeChild: (end: () => unknown) => {
      const exit = Promise.withResolvers<number>();
      const killCalls: number[] = [];

      return {
        killCalls,
        child: {
          stdin: { end },
          exited: exit.promise,
          kill: () => {
            killCalls.push(1);
            exit.resolve(143);
          },
        },
      };
    },
    startChild: (source: string) => {
      const script = join(folder, 'child.ts');

      writeFileSync(script, source);

      return Bun.spawn([process.execPath, script], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      });
    },
  };
}

test('it lets a child remove what it made outside the run folder', async () => {
  const ctx = setupTest();
  const leftover = join(ctx.folder, 'leftover');

  // like the bench's children, it makes a folder and removes it when its stdin ends
  const child = ctx.startChild(`
import { mkdirSync, rmSync } from 'node:fs';
mkdirSync(${JSON.stringify(leftover)});
process.stdout.write('{"ready":true}\\n');
for await (const chunk of Bun.stdin.stream()) { void chunk; }
rmSync(${JSON.stringify(leftover)}, { recursive: true });
`);

  await readJsonLines(child.stdout).readNext();
  await stopBenchChild(child, 10_000);

  expect(existsSync(leftover)).toBe(false);
});

test('it kills a child that is still running after the grace period', async () => {
  const ctx = setupTest();

  const child = ctx.startChild(`
process.stdout.write('{"ready":true}\\n');
setInterval(() => {}, 1000);
`);

  await readJsonLines(child.stdout).readNext();
  await stopBenchChild(child, 200);

  expect(child.signalCode).toBe('SIGTERM');
});

test('it kills a child after the grace period when closing its stdin never settles', async () => {
  const ctx = setupTest();
  const fake = ctx.buildFakeChild(() => new Promise<void>(() => {}));

  await stopBenchChild(fake.child, 50);

  expect(fake.killCalls).toHaveLength(1);
});

test('it kills a child after the grace period when closing its stdin fails', async () => {
  const ctx = setupTest();
  const fake = ctx.buildFakeChild(() => Promise.reject(new Error('stdin closed')));

  await stopBenchChild(fake.child, 50);

  expect(fake.killCalls).toHaveLength(1);
});
