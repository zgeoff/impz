import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { countGuestSleeps } from '@impz/e2e-harness/count-guest-sleeps';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readToolData } from '@impz/e2e-harness/read-tool-data';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient } from '@impz/e2e-harness/run-imp';
import { startMcpSession } from '@impz/e2e-harness/start-mcp-session';
import { getSuitePrefix } from '@impz/e2e-harness/suites';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  const prefix = getSuitePrefix('mcp');

  const session = await startMcpSession(['--prefix', prefix]);

  stack.defer(async () => {
    await session.close();
  });

  return { prefix, stack, client, session };
}

test('it round-trips a file through an odd path with BusyBox, and a write keeps the mode of the file it replaces', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}files`;
  const path = '/root/-odd dir/-a file $(x).txt';
  const content = 'line one\nünïcode\n';

  const created = await ctx.session.runTool('imp_create', {
    name,
    image: resolveImageName('e2e-tiny'),
    memoryMib: 512,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  expect(readToolData(created)).toStartWith(`Created ${name} (running).`);

  const written = await ctx.session.runTool('imp_write', { imp: name, path, content });
  const read = await ctx.session.runTool('imp_read', { imp: name, path });

  const listed = await ctx.session.runTool('imp_exec', {
    imp: name,
    command: `ls -la '/root/-odd dir'; stat -c %a '${path}'`,
  });

  expect(readToolData(written)).toBe(`Wrote ${Buffer.byteLength(content)} bytes to ${path}.`);
  expect(readToolData(read)).toBe('1  line one\n2  ünïcode\nEnd of file.');

  const edited = await ctx.session.runTool('imp_edit', {
    imp: name,
    path,
    old: 'line one',
    new: 'line two',
  });

  expect(readToolData(edited)).toContain('line 1');

  const secondLine = await ctx.session.runTool('imp_read', { imp: name, path, startLine: 2 });

  expect(readToolData(secondLine)).toBe('2  ünïcode\nEnd of file.');
  expect(readToolData(listed)).not.toContain('.imp-write.');
  expect(readToolData(listed)).toEndWith('\n644\n</output>');

  await ctx.session.runTool('imp_exec', { imp: name, command: `chmod 600 '${path}'` });
  await ctx.session.runTool('imp_write', { imp: name, path, content: 'again\n' });

  const mode = await ctx.session.runTool('imp_exec', {
    imp: name,
    command: `stat -c %a '${path}'; cat '${path}'`,
  });

  expect(readToolData(mode)).toBe('<output>600\nagain\n</output>');
});

test('it writes through a symlink and refuses a directory with BusyBox', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}link`;

  const created = await ctx.session.runTool('imp_create', {
    name,
    image: resolveImageName('e2e-tiny'),
    memoryMib: 512,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  expect(readToolData(created)).toStartWith(`Created ${name} (running).`);

  await ctx.session.runTool('imp_exec', {
    imp: name,
    command:
      "mkdir -p '/root/-odd dir' && echo before > '/root/-odd dir/-target $(x).txt' && ln -sf '/root/-odd dir/-target $(x).txt' /root/link.txt",
  });

  const linked = await ctx.session.runTool('imp_write', {
    imp: name,
    path: '/root/link.txt',
    content: 'through\n',
  });

  const after = await ctx.session.runTool('imp_exec', {
    imp: name,
    command: "[ -L /root/link.txt ] && echo link; cat '/root/-odd dir/-target $(x).txt'",
  });

  const directory = await ctx.session.runTool('imp_write', {
    imp: name,
    path: '/root',
    content: 'x',
  });

  expect(linked.isError).toBeFalse();
  expect(readToolData(after)).toBe('<output>link\nthrough\n</output>');
  expect(directory.isError).toBeTrue();
  expect(directory.content[0]?.text).toContain('/root is a directory');
});

test('it kills a child that left the process group with setsid on a timeout, and leaves a job from an earlier call running', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}setsid`;

  const created = await ctx.session.runTool('imp_create', {
    name,
    image: resolveImageName('e2e-tiny'),
    memoryMib: 512,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
  readToolData(created);

  const started = await ctx.session.runTool('imp_exec', {
    imp: name,
    command: 'nohup sleep 303 >/tmp/job.log 2>&1 &',
  });

  const result = await ctx.session.runTool('imp_exec', {
    imp: name,
    command: `setsid sh -c 'trap "" TERM HUP; sleep 304' >/dev/null 2>&1 & sleep 305`,
    timeoutSeconds: 2,
  });

  const left = await countGuestSleeps(name, '30[45]');
  const jobs = await countGuestSleeps(name, '303');

  expect(readToolData(started)).toBe('Done.');
  expect(readToolData(result)).toContain('Timed out');
  expect(left).toBe(0);
  expect(jobs).toBe(1);
});
