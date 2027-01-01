import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { ExecHandle, ImpClient } from '@impz/client';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';

// an imp that runs, and a client of its impd
export interface ContractGuest {
  readonly client: ImpClient;
  readonly name: string;
}

export interface GuestContractCase {
  readonly title: string;
  readonly check: (guest: ContractGuest) => Promise<void>;
}

const RING_BYTES = 256 * 1024;

// a program that lets its terminal echo nothing and change no line end, so its output is exact
const RAW = 'stty -echo -opost';

// a program that prints its terminal's size each time the size changes
const SIZE_PROGRAM = `${RAW}; trap 'stty size' WINCH; echo ready; while :; do sleep 0.05; done`;

// How the guest agent runs named sessions, as a client of impd sees it. The same cases run on a real
// VM and on the stand-in guest, so the stand-in can't behave as no agent does.
export const GUEST_SESSION_CONTRACT: readonly GuestContractCase[] = [
  {
    title: 'starts a session at offset 0, in an 80 by 24 terminal',
    check: async (guest) => {
      const exec = await openSession(guest, `${RAW}; stty size; exec sleep 60`);
      const started = await exec.started;

      await waitForOutput(exec, '24 80\n');

      const listed = await guest.client.sessions.list({ name: guest.name });

      expect(started).toMatchObject({
        session: 'work',
        created: true,
        output: { bufferStart: 0, offset: 0, end: 0, prelude: 0 },
      });

      expect(listed).toHaveLength(1);

      expect(listed[0]).toMatchObject({
        name: 'work',
        pid: started.pid,
        state: 'running',
        attached: true,
        cols: 80,
        rows: 24,
      });
    },
  },
  {
    title:
      'ends a session with its exit once a client has seen it, and names it as the previous one',
    check: async (guest) => {
      const exec = await openSession(guest, `${RAW}; printf done; exit 5`);
      const started = await readOffsets(exec);
      const exit = await exec.exit;
      const listed = await guest.client.sessions.list({ name: guest.name });
      const attach = await guest.client.openAttach(guest.name, 'work');

      expect(exit).toMatchObject({ code: 5, signal: null });
      expect(listed).toStrictEqual([]);

      await expect(attach.started).rejects.toMatchObject({
        code: 'NO_SESSION',
        data: {
          bootID: started.bootID,
          previous: { executionGeneration: started.executionGeneration, end: 4, exitCode: 5 },
        },
      });
    },
  },
  {
    title: 'keeps the exit of a session that nobody watched for the next attach',
    check: async (guest) => {
      const flag = `/tmp/go-${randomUUID()}`;

      const exec = await openSession(
        guest,
        `${RAW}; while [ ! -e ${flag} ]; do sleep 0.05; done; rm ${flag}; printf late; exit 6`,
      );

      await exec.started;

      exec.close();

      await waitFor(async () => {
        const listed = await guest.client.sessions.list({ name: guest.name });

        expect(listed[0]).toMatchObject({ state: 'running', attached: false });
      });

      await guest.client.run(guest.name, ['touch', flag]);

      await waitFor(
        async () => {
          const listed = await guest.client.sessions.list({ name: guest.name });

          expect(listed[0]).toMatchObject({ state: 'exited', exit: { code: 6, signal: null } });
        },
        { timeoutMs: 4000 },
      );

      const attach = await guest.client.openAttach(guest.name, 'work');
      const text = await readWhole(attach);
      const exit = await attach.exit;

      expect(text).toBe('late');
      expect(exit).toMatchObject({ code: 6 });
    },
  },
  {
    title: 'resumes from the offset a client saw, and sends only what follows',
    check: async (guest) => {
      const exec = await openSession(guest, `${RAW}; printf 0123456789; exec sleep 60`);
      const started = await readOffsets(exec);

      await waitForOutput(exec, '0123456789');

      exec.close();

      const attach = await guest.client.openAttach(guest.name, 'work', {
        resumeFrom: { executionGeneration: started.executionGeneration, offset: 6 },
      });

      const resumed = await attach.started;

      await readExactly(guest, attach, '6789');

      expect(resumed).toMatchObject({
        created: false,
        output: { offset: 6, end: 10, prelude: 0, resume: { kind: 'exact' } },
      });
    },
  },
  {
    title: 'keeps the last 256 KiB of a session, and names the gap before them',
    check: async (guest) => {
      const exec = await openSession(
        guest,
        `${RAW}; head -c 300000 /dev/zero | tr '\\0' x; printf END; exec sleep 60`,
      );

      const started = await readOffsets(exec);

      await waitForOutput(exec, 'END');

      exec.close();

      const attach = await guest.client.openAttach(guest.name, 'work', {
        resumeFrom: { executionGeneration: started.executionGeneration, offset: 0 },
      });

      const resumed = await readOffsets(attach);

      const start = 300_003 - RING_BYTES;

      await readExactly(guest, attach, `${'x'.repeat(RING_BYTES - 3)}END`);

      expect(resumed).toMatchObject({
        bufferStart: start,
        end: 300_003,
        offset: start,
        resume: { kind: 'gap', from: 0, to: start },
      });
    },
  },
  {
    title: 'refuses to resume past the end of the output',
    check: async (guest) => {
      const exec = await openSession(guest, `${RAW}; printf abc; exec sleep 60`);
      const started = await readOffsets(exec);

      await waitForOutput(exec, 'abc');

      const attach = await guest.client.openAttach(guest.name, 'work', {
        resumeFrom: { executionGeneration: started.executionGeneration, offset: 4 },
      });

      await expect(attach.started).rejects.toMatchObject({
        code: 'INVALID_RESUME',
        data: { end: 3, bufferStart: 0 },
      });
    },
  },
  {
    title: 'tells a client that resumes in a new run of the session that the generation changed',
    check: async (guest) => {
      const first = await openSession(guest, `${RAW}; exit 0`);
      const old = await readOffsets(first);

      await first.exit;

      const second = await guest.client.openExec(guest.name, ['sh', '-c', 'exec sleep 60'], {
        tty: true,
        session: 'work',
        resumeFrom: { executionGeneration: old.executionGeneration, offset: 0 },
      });

      const fresh = await readOffsets(second);

      expect(fresh.executionGeneration).not.toBe(old.executionGeneration);

      expect(fresh).toMatchObject({
        offset: 0,
        previous: { executionGeneration: old.executionGeneration, exitCode: 0 },
        resume: {
          kind: 'generation_changed',
          executionGeneration: fresh.executionGeneration,
          firstOffset: 0,
        },
      });
    },
  },
  {
    title: 'gives a session to the client that attaches last, with the output so far',
    check: async (guest) => {
      const first = await openSession(
        guest,
        `${RAW}; printf 'ready '; read line; echo "got $line"; exec sleep 60`,
      );

      await waitForOutput(first, 'ready ');

      const second = await guest.client.openAttach(guest.name, 'work');

      await second.started;

      await expect(first.exit).rejects.toMatchObject({
        code: 'DETACHED',
        data: { reason: 'taken_over' },
      });

      await second.write('plum\n');

      await waitForOutput(second, 'ready got plum\n');
    },
  },
  {
    title: 'redraws a program for a client that attaches, at that client’s size',
    check: async (guest) => {
      const exec = await openSession(guest, SIZE_PROGRAM);

      await waitForOutput(exec, 'ready\n');

      const attach = await guest.client.openAttach(guest.name, 'work', { cols: 100, rows: 30 });

      await waitForOutput(attach, '30 100\n');

      const listed = await guest.client.sessions.list({ name: guest.name });

      expect(listed[0]).toMatchObject({ cols: 100, rows: 30 });
    },
  },
  {
    title: 'redraws a program for a client that attaches at the size it has',
    check: async (guest) => {
      const exec = await openSession(guest, SIZE_PROGRAM);

      await waitForOutput(exec, 'ready\n');

      const attach = await guest.client.openAttach(guest.name, 'work', { cols: 80, rows: 24 });

      await waitForOutput(attach, '24 80\n');
    },
  },
  {
    title: 'gives a program the new size when its client’s terminal changes',
    check: async (guest) => {
      const exec = await openSession(guest, SIZE_PROGRAM);

      await waitForOutput(exec, 'ready\n');

      exec.resize(90, 20);

      await waitForOutput(exec, '20 90\n');

      const listed = await guest.client.sessions.list({ name: guest.name });

      expect(listed[0]).toMatchObject({ cols: 90, rows: 20 });
    },
  },
  {
    title: 'ends a killed session with a hangup, and leaves the others',
    check: async (guest) => {
      const other = await guest.client.openExec(guest.name, ['sleep', '60'], {
        tty: true,
        session: 'other',
      });

      await other.started;

      const exec = await openSession(guest, 'exec sleep 60');

      await exec.started;

      await guest.client.sessions.kill({ name: guest.name, session: 'work' });

      const exit = await exec.exit;
      const listed = await guest.client.sessions.list({ name: guest.name });

      expect(exit).toMatchObject({ code: null, signal: 'SIGHUP' });
      expect(listed.map((session) => session.name)).toStrictEqual(['other']);
    },
  },
  {
    title: 'lets a killed program handle the hangup and choose its own exit',
    check: async (guest) => {
      const exec = await openSession(
        guest,
        `${RAW}; trap 'printf bye; exit 3' HUP; echo ready; while :; do sleep 0.05; done`,
      );

      await waitForOutput(exec, 'ready\n');

      await guest.client.sessions.kill({ name: guest.name, session: 'work' });

      const exit = await exec.exit;

      expect(exit).toMatchObject({ code: 3, signal: null });
    },
  },
  {
    title: 'refuses a 17th session',
    check: async (guest) => {
      const opened = await Promise.all(
        Array.from({ length: 16 }, (_, index) =>
          guest.client.openExec(guest.name, ['sleep', '60'], {
            tty: true,
            session: `s${String(index)}`,
          }),
        ),
      );

      await Promise.all(opened.map((exec) => exec.started));

      const exec = await openSession(guest, 'exec sleep 60');

      await expect(exec.started).rejects.toMatchObject({
        code: 'SESSION_LIMIT',
        message: 'this imp already has 16 sessions',
      });
    },
  },
  {
    title: 'keeps a session, its process and its output through a sleep and a wake',
    check: async (guest) => {
      const exec = await openSession(
        guest,
        `${RAW}; printf before; read line; echo " $line"; exec sleep 60`,
      );

      const started = await exec.started;
      const before = await readOffsets(exec);

      await waitForOutput(exec, 'before');

      await guest.client.imps.sleep({ name: guest.name, waitSeconds: 25 });

      const attach = await guest.client.openAttach(guest.name, 'work', {
        resumeFrom: { executionGeneration: before.executionGeneration, offset: 0 },
      });

      const woken = await attach.started;

      await attach.write('after\n');

      await readExactly(guest, attach, 'before after\n');

      expect(woken).toMatchObject({
        pid: started.pid,
        output: { bootID: before.bootID, coldBoots: before.coldBoots, resume: { kind: 'exact' } },
      });
    },
  },
  {
    title: 'has no session left after a stop and a start, and a new boot ID',
    check: async (guest) => {
      const exec = await openSession(guest, 'exec sleep 60');
      const before = await readOffsets(exec);

      const anotherBoot: unknown = expect.not.stringContaining(before.bootID);

      await guest.client.imps.stop({ name: guest.name, waitSeconds: 25 });
      await guest.client.imps.start({ name: guest.name, waitSeconds: 25 });

      const attach = await guest.client.openAttach(guest.name, 'work');

      await expect(attach.started).rejects.toMatchObject({
        code: 'NO_SESSION',
        data: { bootID: anotherBoot },
      });

      await expect(attach.started).rejects.not.toHaveProperty('data.previous');

      const restarted = await openSession(guest, 'exec sleep 60');
      const fresh = await readOffsets(restarted);

      expect(fresh.coldBoots).toMatchObject([
        { bootID: fresh.bootID, cause: 'start' },
        { bootID: before.bootID, cause: 'start' },
      ]);
    },
  },
  {
    title: 'hands impd all the output and the exit of a logged session',
    check: async (guest) => {
      const exec = await guest.client.openExec(
        guest.name,
        ['sh', '-c', `${RAW}; head -c 400000 /dev/zero | tr '\\0' x; printf END; exit 7`],
        { tty: true, session: 'work', log: true },
      );

      const started = await readOffsets(exec);

      await exec.exit;

      await waitFor(
        async () => {
          const logs = await guest.client.sessions.logs({ name: guest.name });

          expect(logs).toHaveLength(1);

          expect(logs[0]).toMatchObject({
            session: 'work',
            executionGeneration: started.executionGeneration,
            state: 'ended',
            logStart: 0,
            logEnd: 400_003,
            end: 400_003,
            exitCode: 7,
            complete: true,
          });
        },
        { timeoutMs: 4000 },
      );

      expect(started.log).toStrictEqual({ enabled: true });
    },
  },
];

// a session named work that runs the script in a shell
function openSession(guest: ContractGuest, script: string): Promise<ExecHandle> {
  return guest.client.openExec(guest.name, ['sh', '-c', script], { tty: true, session: 'work' });
}

// Reads until the output so far ends as asked. A read that never gets there ends with the test's own
// time limit.
async function waitForOutput(exec: ExecHandle, wanted: string): Promise<void> {
  await readUntil(exec, (text) => text.endsWith(wanted));
}

async function readUntil(exec: ExecHandle, isThere: (text: string) => boolean): Promise<string> {
  const decoder = new TextDecoder();

  const reader = exec.stdout.getReader();
  let text = '';

  try {
    while (!isThere(text)) {
      const chunk = await reader.read();

      if (chunk.done) {
        throw new Error(`the session ended after ${JSON.stringify(text.slice(-200))}`);
      }

      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }

  return text;
}

async function readOffsets(exec: ExecHandle) {
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets', 'the agent places its output by offset');

  return started.output;
}

// what the session sends from here to its end; a Response refuses a stream that was read before
async function readWhole(exec: ExecHandle): Promise<string> {
  const chunks = await Array.fromAsync(exec.stdout);

  return Buffer.concat(chunks).toString();
}

// Reads as many bytes as asked for, then ends the session and reads to the end, so a byte too many
// shows whenever it comes.
async function readExactly(guest: ContractGuest, exec: ExecHandle, wanted: string): Promise<void> {
  const text = await readUntil(exec, (read) => read.length >= wanted.length);

  await guest.client.sessions.kill({ name: guest.name, session: 'work' });

  const rest = await readWhole(exec);

  // a long output would print in full, so the test compares its length first
  expect(text).toHaveLength(wanted.length);
  expect(text === wanted).toBeTrue();
  expect(rest).toBe('');
}
