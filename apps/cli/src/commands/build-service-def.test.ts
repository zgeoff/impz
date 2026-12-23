import { expect, mock, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { RequestSchema, encodeAgentMessage } from '@impz/agent-protocol';
import { createImpClient } from '@impz/client';
import { sendServicesAdd, startStubServiceAgent } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '@impz/daemon/test-utils/vm/dial-stub-agent';
import { awaitWhileAdvancing } from '@impz/shared/test-utils/await-while-advancing';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { UsageError } from '../cli/usage-error';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { buildServiceDef, createLogPrinter, formatLogEvent } from './build-service-def';

async function setupTest(options: { env?: Readonly<Record<string, string>> } = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, {
    rootToken,
    ...(options.env !== undefined && { env: options.env }),
  });

  const dataDir = harness.dataDir;
  const sendClientRequest = (request: Request) => harness.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: rootToken,
    fetch: sendClientRequest,
  });

  return {
    createTestImage: harness.createTestImage,
    fake: harness.fake,
    stack,
    rootToken,
    dataDir,
    client,
    url: harness.url,
    advance: harness.advance,
  };
}

test('#buildServiceDef runs --cmd through the shell', () => {
  expect(buildServiceDef('web', { cmd: 'node server.js', argv: [] })).toStrictEqual({
    name: 'web',
    argv: ['/bin/sh', '-c', 'node server.js'],
  });
});

test('#buildServiceDef takes the words after -- as the argv and the flags for the rest', () => {
  const def = buildServiceDef('web', {
    argv: ['busybox', 'httpd', '-f'],
    env: ['PORT=3000', 'MODE=dev'],
    cwd: '/srv',
    user: 'www-data',
    restart: 'on-failure',
  });

  expect(def).toStrictEqual({
    name: 'web',
    argv: ['busybox', 'httpd', '-f'],
    env: ['PORT=3000', 'MODE=dev'],
    cwd: '/srv',
    user: 'www-data',
    restart: 'on-failure',
  });
});

test.each([
  ['no command', { argv: [] }, 'give the command once: --cmd "…" or after --'],
  [
    'a command given twice',
    { cmd: 'a', argv: ['b'] },
    'give the command once: --cmd "…" or after --',
  ],
  ['an --env with no =', { argv: ['x'], env: ['NOEQUALS'] }, '--env NOEQUALS: want KEY=VALUE'],
  [
    'an --env key that starts with a digit',
    { argv: ['x'], env: ['1X=2'] },
    '--env 1X=2: want KEY=VALUE',
  ],
])('#buildServiceDef refuses %s as a usage error', (_case, args, message) => {
  expect(() => buildServiceDef('web', args)).toThrowWithMessage(UsageError, message);
});

test('#createLogPrinter gives each whole line its service’s name with a prefix', () => {
  const write = mock<(text: string) => void>();
  const printer = createLogPrinter(true, write);

  printer.print({ type: 'log', service: 'web', text: 'GET /\nGET /a' });
  printer.print({ type: 'log', service: 'db', text: 'ready\n' });
  printer.print({ type: 'log', service: 'web', text: 'bc\n' });
  printer.print({ type: 'log', service: 'db', text: 'tail with no end' });
  printer.flush();

  expect(write.mock.calls).toStrictEqual([
    ['web | GET /\n'],
    ['db | ready\n'],
    ['web | GET /abc\n'],
    ['db | tail with no end\n'],
  ]);
});

test('#createLogPrinter writes a line longer than 64 KiB in pieces, each with the prefix', () => {
  const write = mock<(text: string) => void>();
  const printer = createLogPrinter(true, write);

  printer.print({ type: 'log', service: 'web', text: 'x'.repeat(65_536 * 2 + 3) });
  printer.flush();

  expect(write.mock.calls).toStrictEqual([
    [`web | ${'x'.repeat(65_536)}\n`],
    [`web | ${'x'.repeat(65_536)}\n`],
    ['web | xxx\n'],
  ]);
});

test('#createLogPrinter writes text as it comes without a prefix', () => {
  const write = mock<(text: string) => void>();
  const printer = createLogPrinter(false, write);

  printer.print({ type: 'log', service: 'web', text: 'GET' });
  printer.print({ type: 'log', service: 'web', text: ' /\n' });
  printer.flush();

  expect(write.mock.calls).toStrictEqual([['GET'], [' /\n']]);
});

test.each([
  [
    'sleeping',
    { type: 'sleeping', state: 'sleeping' },
    'box is sleeping; waiting for it to run (a follow does not wake it)',
  ],
  ['awake', { type: 'awake' }, 'box runs again'],
  ['restarting', { type: 'restarting' }, 'impd is restarting; the follow ends'],
] as const)('#formatLogEvent says what a %s event means for a follow', (_case, event, line) => {
  expect(formatLogEvent('box', event)).toBe(line);
});

test('#serviceCommand sends the definition to the guest with --env given more than once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const result = await runCLIInProcess({
    args: [
      'service',
      'add',
      'box',
      'web',
      '--env',
      'A=1',
      '--env=B=2',
      '--replace',
      '--cmd',
      'httpd -f',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(agent.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual(
    [
      {
        op: 'services.add',
        def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f'], env: ['A=1', 'B=2'] },
        replace: true,
      },
    ],
  );
});

test('#serviceCommand gives the service its own URL for --port, which impz url prints last', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const added = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd -f -p 3000', '--port', '3000'],
    env,
  });

  const printed = await runCLIInProcess({ args: ['url', 'box'], env });

  expect(added).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(printed.stdout).toEndWith(`${imp.url.replace('//box.', '//web--box.')}\n`);
});

test('it prints the https URL first for impz url when impd has a domain', async () => {
  const ctx = await setupTest({
    env: {
      // the certificate order and the DNS calls go to a closed port
      IMP_E2E: '1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'box' });

  const printed = await runCLIInProcess({
    args: ['url', 'box'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(printed.stdout).toStartWith('https://box.imp.example.com\n');
});

test('#serviceCommand adds the service and then sets the imp’s HTTP port for --http-port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const result = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd -f -p 8081', '--http-port', '8081'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const updated = await ctx.client.imps.get({ name: 'box' });

  // impd writes its audit rows after it answers
  const calls = await waitFor(async () => {
    const listed = await ctx.client.audit.calls({ name: 'box' });

    expect(listed).toHaveLength(3);

    return listed;
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(updated.httpPort).toBe(8081);

  expect(agent.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual(
    [
      {
        op: 'services.add',
        def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f -p 8081'] },
      },
    ],
  );

  expect(calls.map((call) => [call.procedure, call.outcome])).toStrictEqual([
    ['imps.update', 'ok'],
    ['services.add', 'ok'],
    ['imps.create', 'ok'],
  ]);
});

test('#serviceCommand sets no HTTP port when the guest refuses the add', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const agent = await startStubServiceAgent(vsockPath, { knowsServices: true, stack: ctx.stack });

  await sendServicesAdd(dialStubAgent(vsockPath), { name: 'web', argv: ['httpd'] }, false);

  const result = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd -f -p 8081', '--http-port', '8081'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const updated = await ctx.client.imps.get({ name: 'box' });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: CONFLICT: service web already exists\n',
    code: 1,
  });

  expect(imp.httpPort).not.toBe(8081);
  expect(updated.httpPort).toBe(imp.httpPort);

  expect(agent.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual(
    [
      { op: 'services.add', def: { name: 'web', argv: ['httpd'] } },
      { op: 'services.add', def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f -p 8081'] } },
    ],
  );
});

test('#serviceCommand says the service runs and how to set the port when an exec token may not set it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });
  const made = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const result = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd', '--http-port', '8081'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: made.secret },
  });

  const updated = await ctx.client.imps.get({ name: 'box' });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: service web was added and runs, but the HTTP port was not set: setting the HTTP port needs a token with manage. Run `impz set box --http-port 8081` to set it.\n',
    code: 1,
  });

  expect(agent.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual(
    [
      { op: 'services.list' },
      { op: 'services.add', def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd'] } },
    ],
  );

  expect(imp.httpPort).not.toBe(8081);
  expect(updated.httpPort).toBe(imp.httpPort);
});

test('#serviceCommand refuses a bad --http-port before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd', '--http-port', '70000'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --http-port must be at most 65535, not 70000\n',
    code: 2,
  });
});

test('#serviceCommand refuses an unknown --restart before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['service', 'add', 'box', 'web', '--cmd', 'httpd', '--restart', 'sometimes'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --restart must be one of always, on-failure, never\n',
    code: 2,
  });
});

test('#serviceCommand says when a sleeping imp’s last sleep recorded no list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'box' });
  await ctx.client.imps.sleep({ name: 'box' });

  const result = await runCLIInProcess({
    args: ['service', 'ls', 'box', '--json'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '[]\n',
    stderr: 'box is sleeping, and its last sleep recorded no services list\n',
    code: 0,
  });
});

test('#serviceCommand restarts a service, which lists with a new process', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const before = await ctx.client.services.list({ name: 'box' });
  const result = await runCLIInProcess({ args: ['service', 'restart', 'box', 'web'], env });
  const after = await ctx.client.services.list({ name: 'box' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(before.services.map((service) => [service.name, service.pid])).toStrictEqual([
    ['web', 40],
  ]);

  expect(after.services.map((service) => [service.name, service.pid])).toStrictEqual([['web', 41]]);
});

test('#serviceCommand removes a service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const removed = await runCLIInProcess({ args: ['service', 'rm', 'box', 'web'], env });

  expect(removed).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(agent.services).toStrictEqual([]);
});

test('#serviceCommand exits 1 and says so when it removes a service that the imp lacks', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const result = await runCLIInProcess({ args: ['service', 'rm', 'box', 'web'], env });

  expect(result).toStrictEqual({ stdout: '', stderr: expect.toInclude('not found'), code: 1 });
});

test('#logsCommand prints the log of the service it is given as it is', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  agent.writeLog('web', 'GET /\nGET /about\n');

  const result = await runCLIInProcess({ args: ['logs', 'box', 'web', '-n', '1'], env });

  expect(result).toStrictEqual({ stdout: 'GET /about\n', stderr: '', code: 0 });
});

test('#logsCommand puts the name of its service before each line when it is given none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'api', argv: ['httpd'] } });
  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  agent.writeLog('api', 'listening\n');
  agent.writeLog('web', 'GET /\n');

  const result = await runCLIInProcess({ args: ['logs', 'box'], env });

  expect({ ...result, stdout: result.stdout.split('\n').toSorted() }).toStrictEqual({
    stdout: ['', 'api | listening', 'web | GET /'],
    stderr: '',
    code: 0,
  });
});

test('#logsCommand follows a log across a sleep without a wake, and prints each new line once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'box' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  agent.writeLog('web', 'old\n');

  const output = { stdout: '', stderr: '' };

  const following = runCLIInProcess({
    args: ['logs', 'box', 'web', '-f', '-n', '0'],
    env,
    liveOutput: output,
  });

  await waitFor(() => {
    expect(agent.follows).toHaveLength(1);
  });

  agent.writeLog('web', 'before\n');

  await waitFor(() => {
    expect(output.stdout).toBe('before\n');
  });

  await ctx.client.imps.sleep({ name: 'box' });

  agent.stopFollows();

  // the follow looks again on impd's clock, which moves only when the test moves it
  await waitFor(() => {
    ctx.advance(500);

    expect(output.stderr).toBe(
      'impz: box is sleeping; waiting for it to run (a follow does not wake it)\n',
    );
  });

  agent.writeLog('web', 'after\n');

  await ctx.client.imps.wake({ name: 'box' });

  await waitFor(() => {
    ctx.advance(500);

    expect(output.stdout).toBe('before\nafter\n');
  });

  await ctx.client.imps.destroy({ name: 'box' });

  agent.stopFollows();

  const result = await awaitWhileAdvancing(following, () => {
    ctx.advance(500);
  });

  expect(result).toStrictEqual({
    stdout: 'before\nafter\n',
    stderr:
      'impz: box is sleeping; waiting for it to run (a follow does not wake it)\nimpz: box runs again\n',
    code: 0,
  });

  expect(ctx.fake.wakes).toHaveLength(1);
});

test('#logsCommand refuses a line count that is not a number before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['logs', 'box', '-n', 'ten'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --lines must be a whole number, not ten\n',
    code: 2,
  });
});
