import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '../start-test-impd';
import { runLocalCommand } from './run-local-command';

async function setupTest() {
  const impd = await startTestImpd({ guest: { exec: runLocalCommand } });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  return { client: impd.client };
}

test('it gives a command its input, environment and folder, and returns its outputs and exit', async () => {
  const ctx = await setupTest();

  const result = await ctx.client.run(
    'box',
    ['sh', '-c', 'cat; printf " %s %s" "$FRUIT" "$PWD"; printf oops >&2; exit 4'],
    { stdin: 'fresh', env: { FRUIT: 'plum' }, cwd: '/' },
  );

  expect({
    code: result.code,
    stdout: Buffer.from(result.stdout).toString(),
    stderr: Buffer.from(result.stderr).toString(),
  }).toStrictEqual({ code: 4, stdout: 'fresh plum /', stderr: 'oops' });
});

test('it ends a command with the signal that the client sends', async () => {
  const ctx = await setupTest();
  const exec = await ctx.client.openExec('box', ['sleep', '60']);

  await exec.started;

  exec.sendSignal('SIGTERM');

  const exit = await exec.exit;

  expect(exit).toMatchObject({ code: null, signal: 'SIGTERM' });
});

test('it runs a command on a terminal of the client’s size', async () => {
  const ctx = await setupTest();

  const exec = await ctx.client.openExec('box', ['stty', 'size'], {
    tty: true,
    cols: 101,
    rows: 31,
  });

  const shown = await new Response(exec.stdout).text();

  expect(shown).toBe('31 101\r\n');
});
