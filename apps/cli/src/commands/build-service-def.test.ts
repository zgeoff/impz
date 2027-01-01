import { expect, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { faker } from '@faker-js/faker';
import type { Request as AgentRequest } from '@impz/agent-protocol';
import { RequestSchema, encodeAgentMessage } from '@impz/agent-protocol';
import { createImpClient } from '@impz/client';
import { seedServicePort } from '@impz/daemon/test-utils/platform/seed-service-port';
import { awaitWhileAdvancing } from '@impz/shared/test-utils/await-while-advancing';
import type { TestExec } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubServiceAgent } from '@impz/testing/stand-in/vm/start-stub-service-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { UsageError } from '../cli/usage-error';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { buildServiceDef, createLogPrinter, formatLogEvent } from './build-service-def';

async function setupTest(options: { guest?: boolean } = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);
  const requests: AgentRequest[] = [];
  const runs: TestExec[] = [];

  const guest = {
    exec: async (run: TestExec) => {
      runs.push(run);

      await once(run.closed, 'abort');

      return { code: 0 };
    },
  };

  const harness = await startTestImpd(stack, {
    rootToken,
    ...(options.guest !== false && { guest }),
    onGuestRequest: (request) => {
      if (request.op.startsWith('services.')) {
        requests.push(request);
      }
    },
  });

  const writeLog = (index: number, text: string) => {
    const run = runs[index];

    invariant(run);

    run.stdout.write(text);
  };

  const sendClientRequest = (request: Request) => harness.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: rootToken,
    fetch: sendClientRequest,
  });

  return {
    createTestImage: harness.createTestImage,
    db: harness.db,
    stack,
    fake: harness.fake,
    requests,
    writeLog,
    rootToken,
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

test('#servicesCommand sends the definition to the guest with --env given more than once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const result = await runCLIInProcess({
    args: [
      'services',
      'add',
      'box',
      'web',
      '--env',
      'A=1',
      '--env=B=2',
      '--replace',
      '--cmd',
      'httpd -f',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(ctx.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual([
    {
      op: 'services.add',
      def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f'], env: ['A=1', 'B=2'] },
      replace: true,
    },
  ]);
});

test('#servicesCommand gives the service its own URL for --port, which impz url prints last', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const added = await runCLIInProcess({
    args: [
      'services',
      'add',
      'box',
      'web',
      '--cmd',
      'httpd -f -p 3000',
      '--port',
      '3000',
      '--human',
    ],
    env,
  });

  const printed = await runCLIInProcess({ args: ['url', 'box', '--human'], env });

  expect(added).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(printed.stdout).toEndWith(`${imp.url.replace('//box.', '//web--box.')}\n`);
});

test('#servicesCommand adds the service and then sets the imp’s HTTP port for --http-port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const result = await runCLIInProcess({
    args: [
      'services',
      'add',
      'box',
      'web',
      '--cmd',
      'httpd -f -p 8081',
      '--http-port',
      '8081',
      '--human',
    ],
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

  expect(ctx.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual([
    {
      op: 'services.add',
      def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f -p 8081'] },
    },
  ]);

  expect(calls.map((call) => [call.procedure, call.outcome])).toStrictEqual([
    ['imps.update', 'ok'],
    ['services.add', 'ok'],
    ['imps.create', 'ok'],
  ]);
});

test('#servicesCommand sets no HTTP port when the guest refuses the add', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const result = await runCLIInProcess({
    args: [
      'services',
      'add',
      'box',
      'web',
      '--cmd',
      'httpd -f -p 8081',
      '--http-port',
      '8081',
      '--human',
    ],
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

  expect(ctx.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual([
    { op: 'services.add', def: { name: 'web', argv: ['httpd'] } },
    { op: 'services.add', def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd -f -p 8081'] } },
  ]);
});

test('#servicesCommand says the service runs and how to set the port when an exec token may not set it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box' });
  const made = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const result = await runCLIInProcess({
    args: ['services', 'add', 'box', 'web', '--cmd', 'httpd', '--http-port', '8081', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: made.secret },
  });

  const updated = await ctx.client.imps.get({ name: 'box' });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: service web was added and runs, but the HTTP port was not set: setting the HTTP port needs a token with manage. Run `impz update box --http-port 8081` to set it.\n',
    code: 1,
  });

  expect(ctx.requests.map((request) => encodeAgentMessage(RequestSchema, request))).toStrictEqual([
    { op: 'services.list' },
    {
      op: 'services.add-checked',
      service_non_root: true,
      def: { name: 'web', argv: ['/bin/sh', '-c', 'httpd'] },
    },
  ]);

  expect(imp.httpPort).not.toBe(8081);
  expect(updated.httpPort).toBe(imp.httpPort);
});

test('#servicesCommand refuses a bad --http-port before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['services', 'add', 'box', 'web', '--cmd', 'httpd', '--http-port', '70000', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --http-port must be at most 65535, not 70000\n',
    code: 2,
  });
});

test('#servicesCommand refuses an unknown --restart before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['services', 'add', 'box', 'web', '--cmd', 'httpd', '--restart', 'sometimes', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --restart must be one of always, on-failure, never\n',
    code: 2,
  });
});

test('#servicesCommand reports a list that a sleeping imp’s last sleep never recorded, as JSON', async () => {
  const ctx = await setupTest({ guest: false });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '{"services":[],"recorded":false}\n',
    stderr: '',
    code: 0,
  });
});

test('#servicesCommand says when a sleeping imp’s last sleep recorded no list', async () => {
  const ctx = await setupTest({ guest: false });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: 'the imp is asleep, and its last sleep recorded no services list\n',
    stderr: '',
    code: 0,
  });
});

test('#servicesCommand restarts a service, which lists with a new process', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const before = await ctx.client.services.list({ name: 'box' });

  const result = await runCLIInProcess({
    args: ['services', 'restart', 'box', 'web', '--human'],
    env,
  });

  const after = await ctx.client.services.list({ name: 'box' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(before.services.map((service) => [service.name, service.pid])).toStrictEqual([
    ['web', 101],
  ]);

  expect(after.services.map((service) => [service.name, service.pid])).toStrictEqual([
    ['web', 102],
  ]);
});

test('#servicesCommand removes a service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const removed = await runCLIInProcess({
    args: ['services', 'remove', 'box', 'web', '--human'],
    env,
  });

  expect(removed).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  const listed = await ctx.client.services.list({ name: 'box' });

  expect(listed.services).toStrictEqual([]);
});

test('#servicesCommand exits 1 and says so when it removes a service that the imp lacks', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  const result = await runCLIInProcess({
    args: ['services', 'remove', 'box', 'web', '--human'],
    env,
  });

  expect(result).toStrictEqual({ stdout: '', stderr: expect.toInclude('not found'), code: 1 });
});

test('#logsCommand prints the log of the service it is given as it is', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeLog(0, 'GET /\nGET /about\n');

  const result = await runCLIInProcess({
    args: ['services', 'logs', 'box', 'web', '-n', '1', '--human'],
    env,
  });

  expect(result).toStrictEqual({ stdout: 'GET /about\n', stderr: '', code: 0 });
});

test('#logsCommand puts the name of its service before each line when it is given none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'api', argv: ['httpd'] } });
  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeLog(0, 'listening\n');
  ctx.writeLog(1, 'GET /\n');

  const result = await runCLIInProcess({ args: ['services', 'logs', 'box', '--human'], env });

  expect({ ...result, stdout: result.stdout.split('\n').toSorted() }).toStrictEqual({
    stdout: ['', 'api | listening', 'web | GET /'],
    stderr: '',
    code: 0,
  });
});

test('#logsCommand follows a log across a sleep without a wake, and prints each new line once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeLog(0, 'old\n');

  const output = { stdout: '', stderr: '' };

  const following = runCLIInProcess({
    args: ['services', 'logs', 'box', 'web', '-f', '-n', '0', '--human'],
    env,
    liveOutput: output,
  });

  await waitFor(() => {
    expect(ctx.requests.filter((request) => request.op === 'services.logs')).toHaveLength(1);
  });

  ctx.writeLog(0, 'before\n');

  await waitFor(() => {
    expect(output.stdout).toBe('before\n');
  });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  // the follow looks again on impd's clock, which moves only when the test moves it
  await waitFor(() => {
    ctx.advance(500);

    expect(output.stderr).toBe(
      'impz: box is sleeping; waiting for it to run (a follow does not wake it)\n',
    );
  });

  ctx.writeLog(0, 'after\n');

  await ctx.client.imps.wake({ name: 'box', waitSeconds: 25 });

  await waitFor(() => {
    ctx.advance(500);

    expect(output.stdout).toBe('before\nafter\n');
  });

  await ctx.client.imps.remove({ name: 'box', waitSeconds: 25 });

  const result = await awaitWhileAdvancing(following, () => {
    ctx.advance(500);
  });

  expect(result).toStrictEqual({
    stdout: 'before\nafter\n',
    stderr:
      'impz: box is sleeping; waiting for it to run (a follow does not wake it)\n' +
      'impz: box runs again\nimpz: NOT_FOUND: imp box not found\n',
    code: 1,
  });

  expect(ctx.fake.wakes).toHaveLength(1);
});

test('#servicesCommand says that a sleeping imp’s table is from when it went to sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd', '-f'] } });
  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout:
      'NAME  STATE    PID  RESTARTS  LAST EXIT  COMMAND\nweb   running  101  0         -          httpd -f\n',
    stderr: 'impz: box is sleeping: its services as they were when it went to sleep\n',
    code: 0,
  });
});

test('#servicesCommand prints human warnings for unsettled and orphaned service addresses', async () => {
  const ctx = await setupTest({ guest: false });

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const path = ctx.fake.findVsockPath(imp.id);

  invariant(path !== null);

  const agent = await startStubServiceAgent(path, { knowsServices: true, stack: ctx.stack });

  await seedServicePort(ctx.db, imp.id, { service: 'missing', port: 7070 });

  agent.cutNextMutation('after');
  agent.failing.reconcile.add('web');

  await expect(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['httpd'] },
      port: 8080,
    }),
  ).rejects.toThrow();

  agent.cutNextMutation('before');
  agent.failing.reconcile.add('waiting');

  await expect(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'waiting', argv: ['httpd'] },
      port: 65_535,
    }),
  ).rejects.toThrow();

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: expect.stringContaining('httpd'),
    stderr:
      'impz: box: service web has an unsettled address. Wait for settlement and list services again.\n' +
      'impz: box: service address missing points to port 7070 without a service\n' +
      'impz: box: service address waiting on port 65535 is unsettled. Wait for settlement and list services again.\n',
    code: 0,
  });
});

test('#servicesCommand lists a running imp’s services as a table for --human', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd', '-f'] } });

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout:
      'NAME  STATE    PID  RESTARTS  LAST EXIT  COMMAND\nweb   running  101  0         -          httpd -f\n',
    stderr: '',
    code: 0,
  });
});

test.each([
  ['add', ['services', 'add', 'box', 'db', '--cmd', 'postgres']],
  ['restart', ['services', 'restart', 'box', 'web']],
  ['remove', ['services', 'remove', 'box', 'web']],
])('#servicesCommand prints an empty JSON object for %s', async (_verb, args) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd', '-f'] } });

  const result = await runCLIInProcess({
    args,
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});

test.each([
  {
    form: 'one line of JSON per piece',
    flags: [],
    stdout: '{"type":"log","service":"web","text":"ready\\n"}\n',
  },
  { form: 'text after its service’s name', flags: ['--human'], stdout: 'web | ready\n' },
])('#logsCommand prints a log as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd', '-f'] } });

  ctx.writeLog(0, 'ready\n');

  const result = await runCLIInProcess({
    args: ['services', 'logs', 'box', ...row.flags],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0 });
});

test('#logsCommand refuses a line count that is not a number before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['services', 'logs', 'box', '-n', 'ten', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --lines must be a whole number, not ten\n',
    code: 2,
  });
});

test('#logsCommand reads the final output after a service is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeLog(0, 'last line\n');

  await ctx.client.services.remove({ name: 'box', service: 'web' });

  const result = await runCLIInProcess({
    args: ['services', 'logs', 'box', 'web', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ code: 0, stdout: 'last line\n', stderr: '' });
});

test('#servicesCommand lists a fresh process for a saved service after cold boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });

  const before = await ctx.client.services.list({ name: 'box' });

  await ctx.client.imps.stop({ name: 'box', waitSeconds: 25 });
  await ctx.client.imps.start({ name: 'box', waitSeconds: 25 });

  const after = await ctx.client.services.list({ name: 'box' });

  const result = await runCLIInProcess({
    args: ['services', 'list', 'box'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ code: 0, stderr: '', stdout: `${JSON.stringify(after)}\n` });

  expect(after.services.map((entry) => [entry.name, entry.state])).toStrictEqual([
    ['web', 'running'],
  ]);

  expect(after.services[0]?.pid).toBeNumber();
  expect(after.services[0]?.pid).not.toBe(before.services[0]?.pid);
});
