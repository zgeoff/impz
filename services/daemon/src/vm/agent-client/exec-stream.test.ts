import { expect, jest, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DetachedSchema,
  ErrorResponseSchema,
  FRAME_TYPES,
  StartedSchema,
  decodeJsonPayload,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import invariant from 'tiny-invariant';
import type { AgentDial } from '../../core/drivers/vm/types';
import { waitForOutcome } from '../../test-utils/imps/wait-for-outcome';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { AgentWaitError } from './agent-wait-error';
import {
  openAttachStream,
  openCheckedAttachStream,
  openExecStream,
  openTapStream,
} from './exec-stream';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-vsock-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { vsockPath: join(directory, 'vsock.sock') };
}

test('#openExecStream asks the agent for an exec', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['cat'], tty: false });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({ op: 'exec', argv: ['cat'], tty: false });
});

test('#openExecStream streams stdin in, then output and the exit out', async () => {
  const ctx = setupTest();

  await startTestGuest(ctx.vsockPath, {
    exec: async (run) => {
      for await (const chunk of run.stdin) {
        run.stdout.write(chunk);
      }

      run.stderr.write('bye');

      return { code: 3 };
    },
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['cat'], tty: false });

  stream.writeStdin(new TextEncoder().encode('hi'));
  stream.closeStdin();

  const events = await Array.fromAsync(stream.events());

  // the guest counts its PIDs from 101
  expect(stream.pid).toBe(101);

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('hi') },
    { type: 'stderr', data: new TextEncoder().encode('bye') },
    { type: 'exit', code: 3, signal: 0 },
  ]);
});

test('#openExecStream rejects with the agent error when the process cannot start', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'EXEC_FAILED', message: 'start nope: no such file' },
      }),
    );
  });

  await expect(
    openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['nope'], tty: false }),
  ).rejects.toMatchObject({
    code: 'EXEC_FAILED',
    detail: 'start nope: no such file',
  });
});

test('#openExecStream rejects and closes its connection when STARTED never comes', async () => {
  const ctx = setupTest();
  const closed = Promise.withResolvers<void>();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.on('close', () => {
      closed.resolve();
    });
  });

  await expect(
    openExecStream(
      dialStubAgent(ctx.vsockPath),
      { argv: ['sleep'], tty: false },
      { startTimeoutMs: 1 },
    ),
  ).rejects.toThrowWithMessage(AgentWaitError, 'the agent sent no exec start within 1 ms');

  await expect(closed.promise).toResolve();
});

test('#openExecStream rejects when the agent closes the connection before the process starts', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end();
  });

  await expect(
    openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['true'], tty: false }),
  ).rejects.toThrowWithMessage(
    Error,
    'agent closed the exec connection before the process started',
  );
});

test('#openExecStream rejects when the first frame from the agent is not STARTED', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(encodeFrame(FRAME_TYPES.stdout, new TextEncoder().encode('early')));
  });

  await expect(
    openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['true'], tty: false }),
  ).rejects.toThrowWithMessage(Error, 'agent exec: expected STARTED, got frame type 8');
});

test('#openExecStream rejects with AGENT_OUTDATED and closes the connection when an agent from before sessions starts a session exec plain', async () => {
  const ctx = setupTest();
  const closed = Promise.withResolvers<void>();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.on('close', () => {
      closed.resolve();
    });

    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  await expect(
    openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['sh'], tty: true, session: 'main' }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  await expect(closed.promise).toResolve();
});

test('#openExecStream opens a plain exec with no session', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['true'], tty: false });

  stream.close();

  expect(stream.session).toBeNull();
  expect(stream.created).toBe(false);
  expect(stream.output).toBeNull();
});

test('#openExecStream sends the kill grace to the agent', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, killGraceMs: 2000 }),
    );
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), {
    argv: ['sleep', '9'],
    tty: false,
    killGraceMs: 2000,
  });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'exec',
    argv: ['sleep', '9'],
    tty: false,
    kill_grace_ms: 2000,
  });
});

test("#openExecStream arms the group kill when the agent's STARTED echoes the kill grace", async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, killGraceMs: 2000 }),
    );
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), {
    argv: ['sleep', '9'],
    tty: false,
    killGraceMs: 2000,
  });

  stream.close();

  expect(stream.groupKill).toBe(true);
});

test('#openExecStream leaves the group kill off for an agent that does not echo the kill grace', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), {
    argv: ['sleep', '9'],
    tty: false,
    killGraceMs: 2000,
  });

  stream.close();

  expect(stream.groupKill).toBe(false);
});

test('#openExecStream leaves the group kill off without a kill grace', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), { argv: ['true'], tty: false });

  stream.close();

  expect(stream.groupKill).toBe(false);
});

test('#openExecStream sends an outer exec as the exec.outer op', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), {
    argv: ['ls', '/user'],
    tty: false,
    outer: true,
  });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'exec.outer',
    argv: ['ls', '/user'],
    tty: false,
  });
});

test('#openExecStream rejects an outer exec with AGENT_OUTDATED for an agent from before it', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op exec.outer' },
      }),
    );
  });

  await expect(
    openExecStream(dialStubAgent(ctx.vsockPath), {
      argv: ['ls', '/user'],
      tty: false,
      outer: true,
    }),
  ).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    detail: "the imp's agent has no exec --agent yet; stop and start the imp to update it",
  });
});

test('#openAttachStream asks the agent to attach to the session', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'main' }),
    );
  });

  const stream = await openAttachStream(dialStubAgent(ctx.vsockPath), {
    session: 'main',
    cols: 80,
    rows: 24,
  });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'session.attach',
    session: 'main',
    cols: 80,
    rows: 24,
  });
});

test('#openCheckedAttachStream writes the checked attach request from the agent contract', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'build' }),
    );
  });

  const generation = '0123456789abcdef0123456789abcdef';

  const stream = await openCheckedAttachStream(
    dialStubAgent(ctx.vsockPath),
    {
      session: 'build',
      cols: 120,
      rows: 40,
      resumeFrom: { executionGeneration: generation, offset: 4096 },
    },
    generation,
    undefined,
  );

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual(
    readAgentFixture('host/requests/session.attach-checked.json'),
  );
});

test('#openAttachStream streams the replay, then detached', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'main' }),
    );

    socket.write(encodeFrame(FRAME_TYPES.stdout, new TextEncoder().encode('replay')));
    socket.end(encodeMessageFrame(FRAME_TYPES.detached, DetachedSchema, { reason: 'taken_over' }));
  });

  const stream = await openAttachStream(dialStubAgent(ctx.vsockPath), { session: 'main' });
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('replay') },
    { type: 'detached', reason: 'taken_over' },
  ]);
});

test('#openAttachStream replays as before for an agent from before output offsets', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'main' }),
    );
  });

  const stream = await openAttachStream(dialStubAgent(ctx.vsockPath), { session: 'main' });

  stream.close();

  expect(stream.pid).toBe(42);
  expect(stream.session).toBe('main');
  expect(stream.created).toBe(false);
  expect(stream.output).toStrictEqual({ continuity: 'none' });
});

test('#openAttachStream sends a resume in the agent shape, without wake', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'main' }),
    );
  });

  const stream = await openAttachStream(dialStubAgent(ctx.vsockPath), {
    session: 'main',
    resumeFrom: { executionGeneration: 'e'.repeat(32), offset: 4 },
    wake: false,
  });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'session.attach',
    session: 'main',
    resume_from: { execution_generation: 'e'.repeat(32), offset: 4 },
  });
});

test("#openAttachStream places the session's output from STARTED", async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
        pid: 42,
        session: 'main',
        output: {
          bootId: '11111111-1111-4111-8111-111111111111',
          executionGeneration: 'e'.repeat(32),
          bufferStart: 10,
          end: 20,
          offset: 10,
          prelude: 0,
          previous: {
            executionGeneration: 'd'.repeat(32),
            end: 7,
            exit: { code: 0, signal: 9 },
          },
          resume: { kind: 'gap', from: 4, to: 10 },
        },
      }),
    );
  });

  const stream = await openAttachStream(dialStubAgent(ctx.vsockPath), {
    session: 'main',
    resumeFrom: { executionGeneration: 'e'.repeat(32), offset: 4 },
  });

  stream.close();

  expect(stream.output).toStrictEqual({
    continuity: 'offsets',
    bootID: '11111111-1111-4111-8111-111111111111',
    executionGeneration: 'e'.repeat(32),
    bufferStart: 10,
    end: 20,
    offset: 10,
    prelude: 0,
    coldBoots: [],
    previous: { executionGeneration: 'd'.repeat(32), end: 7, exitCode: null },
    resume: { kind: 'gap', from: 4, to: 10 },
  });
});

test("#openAttachStream rejects with NO_SESSION carrying the agent's data in the API shape", async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: {
          code: 'NO_SESSION',
          message: 'no session "main"',
          data: {
            bootId: '11111111-1111-4111-8111-111111111111',
            previous: {
              executionGeneration: 'd'.repeat(32),
              end: 7,
              exit: { code: 3, signal: 0 },
            },
          },
        },
      }),
    );
  });

  await expect(
    openAttachStream(dialStubAgent(ctx.vsockPath), { session: 'main' }),
  ).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootID: '11111111-1111-4111-8111-111111111111',
      coldBoots: [],
      previous: { executionGeneration: 'd'.repeat(32), end: 7, exitCode: 3 },
    },
  });
});

test("#openAttachStream rejects with INVALID_RESUME carrying the agent's data in the API shape", async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: {
          code: 'INVALID_RESUME',
          message: 'offset past the end',
          data: { end: 20, bufferStart: 10 },
        },
      }),
    );
  });

  await expect(
    openAttachStream(dialStubAgent(ctx.vsockPath), {
      session: 'main',
      resumeFrom: { executionGeneration: 'e'.repeat(32), offset: 99 },
    }),
  ).rejects.toMatchObject({ code: 'INVALID_RESUME', data: { end: 20, bufferStart: 10 } });
});

test('#openAttachStream drops error data that does not parse', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'NO_SESSION', message: 'no session "main"', data: { bootId: 'a/b' } },
      }),
    );
  });

  await expect(
    openAttachStream(dialStubAgent(ctx.vsockPath), { session: 'main' }),
  ).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: undefined,
  });
});

test('#openAttachStream rejects with AGENT_OUTDATED for an agent from before sessions', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op' },
      }),
    );
  });

  await expect(
    openAttachStream(dialStubAgent(ctx.vsockPath), { session: 'main' }),
  ).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    detail: "the imp's agent has no sessions yet; stop and start the imp to update it",
  });
});

test('#openTapStream asks the agent to tap the session from the resume point', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42, session: 'main' }),
    );
  });

  const stream = await openTapStream(dialStubAgent(ctx.vsockPath), 'main', {
    executionGeneration: 'e'.repeat(32),
    offset: 9,
  });

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'session.tap',
    session: 'main',
    resume_from: { execution_generation: 'e'.repeat(32), offset: 9 },
  });
});

test('#openTapStream reports the log as on when a logged STARTED says so', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
        pid: 42,
        session: 'main',
        output: {
          bootId: '11111111-1111-4111-8111-111111111111',
          executionGeneration: 'e'.repeat(32),
          bufferStart: 0,
          end: 9,
          offset: 9,
          prelude: 0,
          resume: { kind: 'exact' },
          log: true,
        },
      }),
    );
  });

  const stream = await openTapStream(dialStubAgent(ctx.vsockPath), 'main');

  stream.close();

  expect(stream.output).toStrictEqual({
    continuity: 'offsets',
    bootID: '11111111-1111-4111-8111-111111111111',
    executionGeneration: 'e'.repeat(32),
    bufferStart: 0,
    end: 9,
    offset: 9,
    prelude: 0,
    coldBoots: [],
    resume: { kind: 'exact' },
    log: { enabled: true },
  });
});

test('#openTapStream rejects with AGENT_OUTDATED for an agent from before session logs', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op' },
      }),
    );
  });

  await expect(openTapStream(dialStubAgent(ctx.vsockPath), 'main')).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    detail: "the imp's agent has no session logs yet; stop and start the imp to update it",
  });
});

test.each([
  ['a slash', '/'],
  ['a backslash', '\\'],
  ['a path with a slash', 'a/b'],
  ['a path with a backslash', String.raw`a\b`],
  ['the parent directory', '..'],
  ['the current directory', '.'],
  ['a relative traversal', '../../../evil'],
  ['a backslash traversal', String.raw`..\..\evil`],
  ['an absolute path', '/etc/passwd'],
  ['a drive path', String.raw`C:\evil`],
  ['a NUL', '\0'],
  ['a NUL inside a name', 'a\0b'],
  ['a value of 4096 characters', 'x'.repeat(4096)],
  ['an empty value', ''],
  ['31 hex characters and a slash', `${'a'.repeat(31)}/`],
  ['31 hex characters and a backslash', `${'a'.repeat(31)}\\`],
  ['a traversal between hex characters', `${'a'.repeat(16)}/../${'a'.repeat(13)}`],
  ['a slash and 31 hex characters', `/${'a'.repeat(31)}`],
  ['31 hex characters and a NUL', `${'a'.repeat(31)}\0`],
  ['31 hex characters', 'a'.repeat(31)],
  ['33 hex characters', 'a'.repeat(33)],
  ['32 uppercase hex characters', 'A'.repeat(32)],
  ['32 letters that are not hex', 'g'.repeat(32)],
  ['a UUID', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
])('#openTapStream rejects a STARTED whose generation is %s', async (_label, value) => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
        pid: 42,
        session: 'main',
        output: {
          bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
          executionGeneration: value,
          bufferStart: 0,
          end: 0,
          offset: 0,
          prelude: 0,
          log: true,
        },
      }),
    );
  });

  await expect(openTapStream(dialStubAgent(ctx.vsockPath), 'main')).rejects.toThrowWithMessage(
    Error,
    'agent exec: STARTED names a session, generation or boot the agent never makes',
  );
});

test.each([
  ['a slash', '/'],
  ['a backslash', '\\'],
  ['a path with a slash', 'a/b'],
  ['a path with a backslash', String.raw`a\b`],
  ['the parent directory', '..'],
  ['the current directory', '.'],
  ['a relative traversal', '../../../evil'],
  ['a backslash traversal', String.raw`..\..\evil`],
  ['an absolute path', '/etc/passwd'],
  ['a drive path', String.raw`C:\evil`],
  ['a NUL', '\0'],
  ['a NUL inside a name', 'a\0b'],
  ['a value of 4096 characters', 'x'.repeat(4096)],
  ['a UUID that ends in a slash', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1/'],
  ['a UUID that ends in a backslash', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1\\'],
  ['a traversal into a UUID', '../c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a UUID and a NUL', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11\0'],
  ['a UUID one character short', 'f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a UUID one character long', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d110'],
  ['an uppercase UUID', '4F3C0F86-8F8B-4C45-A3B4-8E1C1E9B0D11'],
  ['a UUID with a letter that is not hex', '4g3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a UUID without its dashes', '4f3c0f868f8b4c45a3b48e1c1e9b0d11'],
])('#openTapStream rejects a STARTED whose boot id is %s', async (_label, value) => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
        pid: 42,
        session: 'main',
        output: {
          bootId: value,
          executionGeneration: '0123456789abcdef0123456789abcdef',
          bufferStart: 0,
          end: 0,
          offset: 0,
          prelude: 0,
          log: true,
        },
      }),
    );
  });

  await expect(openTapStream(dialStubAgent(ctx.vsockPath), 'main')).rejects.toThrowWithMessage(
    Error,
    'agent exec: STARTED names a session, generation or boot the agent never makes',
  );
});

test.each([
  ['a slash', '/'],
  ['a backslash', '\\'],
  ['a path with a slash', 'a/b'],
  ['a path with a backslash', String.raw`a\b`],
  ['the parent directory', '..'],
  ['the current directory', '.'],
  ['a relative traversal', '../../../evil'],
  ['a backslash traversal', String.raw`..\..\evil`],
  ['an absolute path', '/etc/passwd'],
  ['a drive path', String.raw`C:\evil`],
  ['a NUL', '\0'],
  ['a NUL inside a name', 'a\0b'],
  ['a value of 4096 characters', 'x'.repeat(4096)],
  ['an empty name', ''],
  ['a name and a traversal', 'main/..'],
  ['a name with a backslash', String.raw`main\x`],
  ['a name and a NUL', 'main\0'],
  ['a name of 33 characters', 'a'.repeat(33)],
  ['an uppercase name', 'Main'],
  ['a name that starts with a dash', '-main'],
  ['a name with a dot', 'main.log'],
])('#openTapStream rejects a STARTED whose session name is %s', async (_label, value) => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
        pid: 42,
        session: value,
        output: {
          bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
          executionGeneration: '0123456789abcdef0123456789abcdef',
          bufferStart: 0,
          end: 0,
          offset: 0,
          prelude: 0,
          log: true,
        },
      }),
    );
  });

  await expect(openTapStream(dialStubAgent(ctx.vsockPath), 'main')).rejects.toThrowWithMessage(
    Error,
    'agent exec: STARTED names a session, generation or boot the agent never makes',
  );
});

test('#openExecStream starts when its dial answers after 2000 ms inside the connect budget it is given', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<void>();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 42 }));
  });

  const stubDial = dialStubAgent(ctx.vsockPath);

  const dial: AgentDial = {
    connect: async (port, signal) => {
      await gate.promise;

      return stubDial.connect(port, signal);
    },
  };

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = openExecStream(
    dial,
    { argv: ['docker', 'info'], tty: false },
    { connectTimeoutMs: 10_000 },
  );

  jest.advanceTimersByTime(2500);
  gate.resolve();

  const stream = await opening;

  stream.close();

  expect(stream.pid).toBe(42);
});

test('#openExecStream rejects when its dial is still silent after the connect budget it is given', async () => {
  const dial: AgentDial = { connect: () => new Promise(() => {}) };

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = openExecStream(
    dial,
    { argv: ['docker', 'info'], tty: false },
    { connectTimeoutMs: 20 },
  );

  jest.advanceTimersByTime(20);

  await expect(opening).rejects.toMatchObject({ name: 'AgentConnectTimeoutError', timeoutMs: 20 });
});

test('#openExecStream gives a connection 10 s when no budget is given', async () => {
  const dial: AgentDial = { connect: () => new Promise(() => {}) };

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = openExecStream(dial, { argv: ['true'], tty: false });

  jest.advanceTimersByTime(10_000);

  await expect(opening).rejects.toMatchObject({
    name: 'AgentConnectTimeoutError',
    timeoutMs: 10_000,
  });
});

test('#openExecStream sends no start when the client leaves during dial', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 71 }));
  });

  const controller = new AbortController();

  const dial = dialStubAgent(ctx.vsockPath);

  const delayed: AgentDial = {
    connect: async (port, signal) => {
      const stream = await dial.connect(port, signal);

      controller.abort(new Error('left during dial'));

      return stream;
    },
  };

  const opening = openExecStream(
    delayed,
    { argv: ['true'], tty: false },
    { signal: controller.signal },
  );

  await expect(opening).rejects.toThrow('left during dial');

  expect(agent.received).toBeEmpty();
});

test('#openExecStream cancels the dial without waiting for it to answer', async () => {
  const pending = Promise.withResolvers<never>();

  onTestFinished(() => {
    pending.reject(new Error('dial ended'));
  });

  const controller = new AbortController();

  const dial = {
    connect: (_port: number, signal?: AbortSignal) => {
      signal?.addEventListener(
        'abort',
        () => {
          pending.reject(signal.reason);
        },
        { once: true },
      );

      return pending.promise;
    },
  };

  const opening = openExecStream(
    dial,
    { argv: ['true'], tty: false },
    { signal: controller.signal },
  );

  controller.abort(new Error('client left'));

  const outcome = await waitForOutcome(opening, 500);

  expect(outcome).toBe('failed');

  await expect(opening).rejects.toThrow('client left');
});
