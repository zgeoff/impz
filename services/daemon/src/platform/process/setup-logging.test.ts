import { expect, onTestFinished, test } from 'bun:test';
import { getLogger, resetSync, withContext } from '@logtape/logtape';
import { getImpdLogger } from './get-impd-logger';
import { setupLogging } from './setup-logging';

function setupTest() {
  const lines: string[] = [];

  setupLogging(['host', 'job'], (line) => {
    lines.push(line);
  });

  onTestFinished(() => {
    resetSync();
  });

  return { lines };
}

test('it writes a line with the level, the category and the message', () => {
  const ctx = setupTest();

  getImpdLogger('broker').info('listening on :{port}', { port: 8443 });

  expect(ctx.lines).toStrictEqual(['INFO impd.broker listening on :8443\n']);
});

test('it writes the leading properties a logger holds, in the order they were asked for', () => {
  const ctx = setupTest();

  getImpdLogger('backup').with({ job: 'nightly', host: 'one', tries: '2' }).warning('late');

  expect(ctx.lines).toStrictEqual(['WARNING impd.backup host=one job=nightly late\n']);
});

test('it writes the leading properties of the context of a line, across an await', async () => {
  const ctx = setupTest();

  await withContext({ job: 'nightly' }, async () => {
    await Promise.resolve();

    getImpdLogger('backup').info('done');
  });

  expect(ctx.lines).toStrictEqual(['INFO impd.backup job=nightly done\n']);
});

test('it writes an error value with its message', () => {
  const ctx = setupTest();

  getImpdLogger('api').error('rpc failed: {failure}', { failure: new Error('boom') });

  expect(ctx.lines).toSatisfyAll((line: string) => line.startsWith('ERROR impd.api rpc failed: '));
  expect(ctx.lines.join('')).toInclude('boom');
});

test('it escapes the line breaks inside a message, so each record is one line', () => {
  const ctx = setupTest();

  getImpdLogger('api').error('first\r\nsecond {failure}', { failure: new Error('boom') });

  expect(ctx.lines).toSatisfyAll((line: string) => line.indexOf('\n') === line.length - 1);
  expect(ctx.lines.join('')).toStartWith(String.raw`ERROR impd.api first\r\nsecond `);
});

test('it writes no line for a logger outside impd', () => {
  const ctx = setupTest();

  getLogger(['other']).info('elsewhere');

  expect(ctx.lines).toStrictEqual([]);
});

test('it writes each line to stdout when given no writer', async () => {
  const child = Bun.spawn(
    [
      'bun',
      '-e',
      `import { getImpdLogger } from './get-impd-logger';
import { setupLogging } from './setup-logging';
setupLogging([]);
getImpdLogger('gc').info('removed 2 drives');`,
    ],
    { cwd: import.meta.dir, stdout: 'pipe' },
  );

  onTestFinished(() => {
    child.kill();
  });

  const stdout = await new Response(child.stdout).text();

  expect(stdout).toBe('INFO impd.gc removed 2 drives\n');
});
