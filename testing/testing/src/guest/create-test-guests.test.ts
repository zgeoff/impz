import { expect, onTestFinished, test } from 'bun:test';
import { fromJson } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  RequestSchema,
  decodeJsonPayload,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readGuestReply } from '../test-utils/read-guest-reply';
import { GUEST_OPERATIONS } from './guest-operations';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { guest: { exec: () => ({ code: 0 }) } });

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
    'services.logs': 'NO_SERVICE',
    'services.remove': 'NO_SERVICE',
    'services.restart': 'NO_SERVICE',
    'session.attach': 'NO_SESSION',
    'session.kill': 'NO_SESSION',
    'session.tap': 'NO_SESSION',
  };

  return {
    client: harness.client,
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
