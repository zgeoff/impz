import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { countGuestSleeps } from '@impz/e2e-harness/count-guest-sleeps';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readToolData } from '@impz/e2e-harness/read-tool-data';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent, removeTokenIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readImp } from '@impz/e2e-harness/run-imp';
import { startHttpMcpSession, startMcpSession } from '@impz/e2e-harness/start-mcp-session';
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

test.each([
  ['BusyBox', { image: resolveImageName('e2e-tiny') }],
  ['coreutils', {}],
])(
  'it round-trips a file through an odd path with %s, and a write keeps the mode of the file it replaces',
  async (tools, image) => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}files-${tools.toLowerCase()}`;
    const path = '/root/-odd dir/-a file $(x).txt';
    const content = 'line one\nünïcode\n';

    const created = await ctx.session.runTool('imp_create', { name, memoryMib: 512, ...image });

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
  },
);

test.each([
  ['BusyBox', { image: resolveImageName('e2e-tiny') }],
  ['coreutils', {}],
])('it writes through a symlink and refuses a directory with %s', async (tools, image) => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}link-${tools.toLowerCase()}`;

  const created = await ctx.session.runTool('imp_create', { name, memoryMib: 512, ...image });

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

test('it carries bytes that are not UTF-8 as base64', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}b64`;
  const bytes = Buffer.from([0, 1, 254, 255, 10]).toString('base64');

  const created = await ctx.session.runTool('imp_create', {
    name,
    image: resolveImageName('e2e-tiny'),
    memoryMib: 512,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
  readToolData(created);

  await ctx.session.runTool('imp_write', {
    imp: name,
    path: '/tmp/bin.dat',
    content: bytes,
    encoding: 'base64',
  });

  const asText = await ctx.session.runTool('imp_read', { imp: name, path: '/tmp/bin.dat' });

  const asBase64 = await ctx.session.runTool('imp_read', {
    imp: name,
    path: '/tmp/bin.dat',
    encoding: 'base64',
  });

  expect(asText.isError).toBeTrue();

  expect(asText.content[0]?.text).toBe(
    '/tmp/bin.dat is not valid UTF-8; read it with encoding base64',
  );

  expect(readToolData(asBase64)).toBe(bytes);
});

test.each([
  ['BusyBox', { image: resolveImageName('e2e-tiny') }],
  ['coreutils', {}],
])(
  'it kills the whole process group on a timeout with %s, a nohup child that ignores SIGTERM included',
  async (tools, image) => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}group-${tools.toLowerCase()}`;

    const created = await ctx.session.runTool('imp_create', { name, memoryMib: 512, ...image });

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
    readToolData(created);

    const result = await ctx.session.runTool('imp_exec', {
      imp: name,
      command: `nohup sh -c 'trap "" TERM HUP; sleep 301' >/dev/null 2>&1 & sleep 302`,
      timeoutSeconds: 2,
    });

    const left = await countGuestSleeps(name, '30[12]');

    expect(readToolData(result)).toContain('Timed out');
    expect(left).toBe(0);
  },
);

test.each([
  ['BusyBox', { image: resolveImageName('e2e-tiny') }],
  ['coreutils', {}],
])(
  'it kills a child that left the process group with setsid on a timeout with %s',
  async (tools, image) => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}setsid-${tools.toLowerCase()}`;

    const created = await ctx.session.runTool('imp_create', { name, memoryMib: 512, ...image });

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
    readToolData(created);

    const result = await ctx.session.runTool('imp_exec', {
      imp: name,
      command: `setsid sh -c 'trap "" TERM HUP; sleep 304' >/dev/null 2>&1 & sleep 305`,
      timeoutSeconds: 2,
    });

    const left = await countGuestSleeps(name, '30[45]');

    expect(readToolData(result)).toContain('Timed out');
    expect(left).toBe(0);
  },
);

test('it lets a job started with nohup and & outlive the call that started it', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}job`;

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

  const running = await countGuestSleeps(name, '303');

  expect(readToolData(started)).toBe('Done.');
  expect(running).toBe(1);
});

test('it runs a 15 s command over HTTP for a token held to the prefix, and refuses it outside', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}http`;
  const tokenName = `${ctx.prefix}agent`;
  const other = 'e2e-other-http';

  // The outside name must be free, so the cleanup below takes only what this
  // test made.
  const taken = await readImp(other);

  expect(taken).toBeUndefined();

  const created = await ctx.session.runTool('imp_create', {
    name,
    image: resolveImageName('e2e-tiny'),
    memoryMib: 512,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
  readToolData(created);

  const token = await ctx.client.tokens.create({
    name: tokenName,
    scope: 'manage',
    imps: [`${ctx.prefix}*`],
  });

  registerRemoval(ctx.stack, config.keep, () => removeTokenIfPresent(ctx.client, tokenName));

  const agent = await startHttpMcpSession(token.secret);

  ctx.stack.defer(async () => {
    await agent.close();
  });

  const startedAt = performance.now();

  const long = await agent.runTool('imp_exec', {
    imp: name,
    command: 'sleep 15; echo done',
    timeoutSeconds: 60,
    waitSeconds: 30,
  });

  const seconds = (performance.now() - startedAt) / 1000;

  console.log(
    `mcp http: a 15 s exec answered after ${seconds.toFixed(1)} s, ${String(agent.readKeepalives())} keepalives`,
  );

  const outside = await agent.runTool('imp_create', { name: other });

  // A regressed refusal, or a create that failed after its insert, leaves an
  // imp; the removal passes over a name that was never made.
  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, other));

  const ended = await agent.close();

  expect(readToolData(long)).toBe('<output>done\n</output>');
  expect(agent.readKeepalives()).toBeGreaterThanOrEqual(2);
  expect(outside.isError).toBeTrue();
  expect(outside.content[0]?.text).toStartWith('FORBIDDEN: ');
  expect(ended).toBe(204);
}, 60_000);
