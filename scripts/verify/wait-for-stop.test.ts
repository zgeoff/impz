import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';

test('it holds a process with nothing else to do until a SIGTERM', async () => {
  const script = `
    import { waitForStop } from ${JSON.stringify(join(import.meta.dir, 'wait-for-stop.ts'))};

    let isSignalled = false;

    // registered before the helper's own listener, so it has run by the time the helper settles
    process.once('SIGTERM', () => {
      isSignalled = true;
    });

    const stopped = waitForStop();

    console.log('waiting');

    await stopped;

    // no exit call, so a timer the helper leaves running keeps the process up and fails the test
    process.exitCode = isSignalled ? 0 : 1;
  `;

  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'ignore' });

  onTestFinished(() => {
    child.kill('SIGKILL');
  });

  await child.stdout.getReader().read();

  // a process that starts now and ends for want of work outlives one that already had none
  await Bun.spawn([process.execPath, '-e', '']).exited;

  child.kill('SIGTERM');

  const exitCode = await child.exited;

  expect(exitCode).toBe(0);
});
