import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { fromJson } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  RequestSchema,
  ServicesListSchema,
  StartedSchema,
  decodeJsonPayload,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { openExecStream } from '@impz/daemon/host/vm/agent-client/exec-stream';
import { dialStubAgent } from '@impz/daemon/test-utils/vm/dial-stub-agent';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readGuestReply } from '../test-utils/read-guest-reply';
import type { TestExecHandler } from '../types';
import { GUEST_OPERATIONS } from './guest-operations';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const command: { run: TestExecHandler } = { run: () => ({ code: 0 }) };

  const harness = await startTestImpd(stack, { guest: { exec: (run) => command.run(run) } });

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'box' });

  const imp = await harness.client.imps.get({ name: 'box' });

  const ids = new Map([[0, imp.id]]);

  const getID = (index: number) => {
    const id = ids.get(index);

    invariant(id !== undefined);

    return id;
  };

  const findFile = (index: number, path: string) => harness.findGuestFile(getID(index), path);

  const readSocket = (index = 0): string => {
    const path = harness.fake.findVsockPath(getID(index));

    invariant(path !== null, 'a running imp has an agent socket');

    return path;
  };

  const readFileReply = async (index: number, request: Parameters<typeof readGuestReply>[1]) => {
    if (!ids.has(index)) {
      await harness.imps.createImp({ name: 'shed' });

      const other = await harness.client.imps.get({ name: 'shed' });

      ids.set(index, other.id);
    }

    const frame = await readGuestReply(readSocket(index), request);

    invariant(frame.type === FRAME_TYPES.response, 'expected a file response');

    return decodeMessageFrame(ErrorResponseSchema, frame).error?.code ?? decodeJsonPayload(frame);
  };

  const readFixtureReply = async (op: string) => {
    const fixture = readAgentFixture(`host/requests/${op}.json`);
    const request = fromJson(RequestSchema, fixture);

    const frame = await readGuestReply(readSocket(), request);

    return decodeMessageFrame(ErrorResponseSchema, frame).error?.code ?? 'accepted';
  };

  // Each request starts alone, with no prior listener, session or service.
  const refusals: Partial<Record<(typeof GUEST_OPERATIONS)[number], string>> = {
    'agent.accept': 'NO_CONNECTION',
    claim: 'UNKNOWN_OP',
    dial: 'DIAL_FAILED',
    'services.add-checked': 'BAD_REQUEST',
    'services.logs': 'NO_SERVICE',
    'services.remove': 'NO_SERVICE',
    'services.remove-checked': 'BAD_REQUEST',
    'services.restart': 'NO_SERVICE',
    'services.restart-checked': 'SERVICE_FORBIDDEN',
    'session.attach': 'NO_SESSION',
    'session.attach-checked': 'NO_SESSION',
    'session.kill': 'NO_SESSION',
    'session.tap': 'NO_SESSION',
  };

  return {
    client: harness.client,
    command,
    readSocket,
    readFixtureReply,
    refusals,
    readFileReply,
    findFile,
  };
}

test.each(GUEST_OPERATIONS)('it routes %s to a newly booted guest', async (op) => {
  const ctx = await setupTest();
  const reply = await ctx.readFixtureReply(op);

  expect(reply).toBe(ctx.refusals[op] ?? 'accepted');
});

test.each(GUEST_OPERATIONS)('it routes %s after sleep and wake', async (op) => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  const reply = await ctx.readFixtureReply(op);

  expect(reply).toBe(ctx.refusals[op] ?? 'accepted');
});

test('it consumes an addressed add once after a warm wake', async () => {
  const ctx = await setupTest();

  await ctx.readFixtureReply('services.prepare');
  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  const added = await ctx.readFixtureReply('services.add-checked');
  const repeated = await ctx.readFixtureReply('services.add-checked');

  const frame = await readGuestReply(ctx.readSocket(), {
    op: 'services.reconcile',
    service: 'web',
    serviceAttempt: 'address-attempt',
  });

  const reconciled = decodeMessageFrame(ServicesListSchema, frame);

  expect({
    added,
    repeated,
    services: reconciled.services.map((service) => ({
      name: service.name,
      attempt: service.def?.addressAttempt,
      argv: service.def?.argv,
    })),
  }).toStrictEqual({
    added: 'accepted',
    repeated: 'BAD_REQUEST',
    services: [{ name: 'web', attempt: 'address-attempt', argv: [] }],
  });
});

test('it consumes a prepared removal and reports the service absent', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });
  await ctx.readFixtureReply('services.prepare');

  const removed = await ctx.readFixtureReply('services.remove-checked');
  const repeated = await ctx.readFixtureReply('services.remove-checked');

  const frame = await readGuestReply(ctx.readSocket(), {
    op: 'services.reconcile',
    service: 'web',
    serviceAttempt: 'address-attempt',
  });

  const reconciled = decodeMessageFrame(ServicesListSchema, frame);

  expect({ removed, repeated, services: reconciled.services }).toStrictEqual({
    removed: 'accepted',
    repeated: 'BAD_REQUEST',
    services: [],
  });
});

test('it revokes a prepared add when reconciliation observes that it has yet to apply', async () => {
  const ctx = await setupTest();

  await ctx.readFixtureReply('services.prepare');
  await ctx.readFixtureReply('services.reconcile');

  const reply = await ctx.readFixtureReply('services.add-checked');

  expect(reply).toBe('BAD_REQUEST');
});

test('it leaves the attempt prepared when an addressed add has an invalid definition', async () => {
  const ctx = await setupTest();

  await ctx.readFixtureReply('services.prepare');

  const invalid = await readGuestReply(ctx.readSocket(), {
    op: 'services.add-checked',
    def: { name: 'web', argv: [] },
    serviceAttempt: 'address-attempt',
  });

  const added = await ctx.readFixtureReply('services.add-checked');

  const error = decodeMessageFrame(ErrorResponseSchema, invalid).error;

  expect({
    code: error?.code,
    message: error?.message,
    added,
  }).toStrictEqual({
    code: 'BAD_REQUEST',
    message: 'argv is empty',
    added: 'accepted',
  });
});

test.each([
  { op: 'services.prepare', service: 'web', serviceAttempt: '' },
  { op: 'services.prepare', service: '../web', serviceAttempt: 'attempt' },
  { op: 'services.reconcile', service: 'web', serviceAttempt: '' },
  { op: 'services.reconcile', service: '../web', serviceAttempt: 'attempt' },
])('it rejects $op with service $service and attempt "$serviceAttempt"', async (request) => {
  const ctx = await setupTest();
  const reply = await readGuestReply(ctx.readSocket(), request);

  expect(decodeMessageFrame(ErrorResponseSchema, reply).error?.code).toBe('BAD_REQUEST');
});

test('it restarts a checked non-root service without consuming a reservation', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['httpd'] } });
  await ctx.readFixtureReply('services.prepare');

  const restart = await readGuestReply(ctx.readSocket(), {
    op: 'services.restart-checked',
    service: 'web',
    serviceNonRoot: true,
    serviceAttempt: 'address-attempt',
  });

  const removed = await ctx.readFixtureReply('services.remove-checked');

  expect({
    restart: decodeMessageFrame(ErrorResponseSchema, restart).error,
    removed,
  }).toStrictEqual({
    restart: undefined,
    removed: 'accepted',
  });
});

test('it opens a checked attach to the requested generation', async () => {
  const ctx = await setupTest();

  ctx.command.run = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const viewer = await openExecStream(dialStubAgent(ctx.readSocket()), {
    argv: ['live'],
    session: 'work',
    tty: true,
  });

  onTestFinished(viewer.close);
  invariant(viewer.output?.continuity === 'offsets');

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'session.attach-checked',
    session: 'work',
    expectedExecutionGeneration: viewer.output.executionGeneration,
  });

  expect(reply.type).toBe(FRAME_TYPES.started);

  const attached = decodeMessageFrame(StartedSchema, reply);

  expect(attached.created ?? false).toBeFalse();
  expect(attached.output?.executionGeneration).toBe(viewer.output.executionGeneration);
});

test('it returns recovery data for a checked attach after the session has exited', async () => {
  const ctx = await setupTest();

  const viewer = await openExecStream(dialStubAgent(ctx.readSocket()), {
    argv: ['exit'],
    session: 'work',
    tty: true,
  });

  onTestFinished(viewer.close);

  const output = viewer.output;

  invariant(output?.continuity === 'offsets');

  await Array.fromAsync(viewer.events());

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'session.attach-checked',
    session: 'work',
  });

  expect(decodeMessageFrame(ErrorResponseSchema, reply).error).toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootId: output.bootID,
      previous: { executionGeneration: output.executionGeneration, exit: { code: 0 } },
    },
  });
});

test.each([
  { description: 'a missing generation', generation: undefined },
  { description: 'a stale generation', generation: 'stale' },
])('it refuses a checked attach with $description and keeps the viewer', async (row) => {
  const ctx = await setupTest();

  const finish = Promise.withResolvers<void>();

  const output = new TextEncoder().encode('viewer still attached');

  onTestFinished(() => {
    finish.resolve();
  });

  ctx.command.run = async (run) => {
    await finish.promise;

    run.stdout.write(output);

    return { code: 0 };
  };

  const viewer = await openExecStream(dialStubAgent(ctx.readSocket()), {
    argv: ['live'],
    session: 'work',
    tty: true,
  });

  onTestFinished(viewer.close);

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'session.attach-checked',
    session: 'work',
    expectedExecutionGeneration: row.generation,
  });

  finish.resolve();

  expect(decodeMessageFrame(ErrorResponseSchema, reply).error?.code).toBe('SESSION_CHANGED');

  await expect(Array.fromAsync(viewer.events())).resolves.toStrictEqual([
    { type: 'stdout', data: output },
    { type: 'exit', code: 0, signal: 0 },
  ]);
});

test('it refuses a checkpoint when the guest is already frozen', async () => {
  const ctx = await setupTest();

  await readGuestReply(ctx.readSocket(), { op: 'freeze' });

  await expect(ctx.client.checkpoints.create({ name: 'box' })).rejects.toThrow();
});

test('it runs the outer command as root', async () => {
  const ctx = await setupTest();

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'exec.outer',
    argv: ['id'],
    user: '0',
  });

  expect(reply.type).toBe(FRAME_TYPES.started);
});

test.each([
  { session: 'shell', message: 'an outer exec takes no session' },
  { user: 'worker', message: 'an outer exec runs as root' },
])('it refuses the request because $message', async (row) => {
  const ctx = await setupTest();

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'exec.outer',
    argv: ['id'],
    session: row.session,
    user: row.user,
  });

  expect(decodeJsonPayload(reply)).toStrictEqual({
    error: { code: 'BAD_REQUEST', message: row.message },
  });
});

test('it refuses an unknown request', async () => {
  const ctx = await setupTest();
  const reply = await readGuestReply(ctx.readSocket(), { op: 'missing' });

  expect(decodeJsonPayload(reply)).toStrictEqual({
    error: { code: 'UNKNOWN_OP', message: 'the test guest has no op missing' },
  });
});

test.each(
  (() => {
    const guest = z.literal([0, 1]).default(0);

    const step = z
      .strictObject({
        guest,
        request: z.json().transform((value) => fromJson(RequestSchema, value)),
        zeroBytes: z.int().nonnegative().optional(),
        reply: z.json(),
      })
      .transform((entry) => {
        if (entry.zeroBytes !== undefined) {
          entry.request.data = new Uint8Array(entry.zeroBytes);
        }

        return entry;
      });

    const file = z
      .strictObject({
        guest,
        path: z.string(),
        data: z.string().nullable().optional(),
        zeroBytes: z.int().positive().optional(),
      })
      .transform((entry) => ({
        ...entry,
        data:
          entry.zeroBytes === undefined
            ? (entry.data ?? null)
            : new Uint8Array(entry.zeroBytes).toBase64(),
      }));

    const row = z.strictObject({
      title: z.string().min(1),
      steps: z.array(step).min(1),
      files: z.array(file),
    });

    return z.array(row).min(1).parse(readAgentFixture('files.json'));
  })(),
)('it $title', async (row) => {
  const ctx = await setupTest();

  const replies = [];

  for (const step of row.steps) {
    const reply = await ctx.readFileReply(step.guest, step.request);

    replies.push(reply);
  }

  const contents = row.files.map((file) => ctx.findFile(file.guest, file.path)?.toBase64() ?? null);

  expect({ replies, contents }).toStrictEqual({
    replies: row.steps.map((step) => step.reply),
    contents: row.files.map((file) => file.data),
  });
});

test.each(
  (() => {
    const row = z.strictObject({ request: z.json(), code: z.string().min(1) });

    return z.array(row).min(1).parse(readAgentFixture('service-errors.json'));
  })(),
)('it refuses a direct request for $request with $code', async (row) => {
  const ctx = await setupTest();

  const request = fromJson(RequestSchema, row.request);

  const frame = await readGuestReply(ctx.readSocket(), request);

  expect({
    type: frame.type,
    code: decodeMessageFrame(ErrorResponseSchema, frame).error?.code,
  }).toStrictEqual({ type: FRAME_TYPES.response, code: row.code });
});
