import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FRAME_TYPES,
  PingSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { startStubFirecrackerApi } from '../../../test-utils/vm/start-stub-firecracker-api';
import { createFirecrackerClient } from './firecracker-client';
import { waitForGuest, waitForParkedGuest } from './wait-for-guest';

async function setupTest(stage: string) {
  const directory = mkdtempSync(join(tmpdir(), 'imp-wait-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'i1');
  const ops: string[] = [];
  const resumedAt: (number | undefined)[] = [];
  const clock = createFakeClock({ startMs: 1_700_000_000_000 });

  mkdirSync(paths.runDir, { recursive: true });

  const api = startStubFirecrackerApi(paths.apiSocket, {
    answers: { 'GET /version': { status: 200, body: { firecracker_version: 'v1.17.0' } } },
  });

  await startStubAgent(paths.vsockSocket, (socket, request) => {
    const decoded = decodeMessageFrame(RequestSchema, request);

    ops.push(decoded.op);

    if (decoded.op === 'resumed') {
      resumedAt.push(decoded.unixMs);
    }

    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
        ok: true,
        version: '0.1.0',
        uptimeMs: 60_000,
        ...(stage === '' ? {} : { stage }),
      }),
    );
  });

  const wait = (expectation: Parameters<typeof waitForGuest>[2]) =>
    waitForGuest(
      {
        createClient: (socketPath, timeouts) =>
          createFirecrackerClient(fetch, socketPath, timeouts),
        clock,
        readFile: () => Buffer.from(''),
        bootVersions: new Map(),
      },
      paths,
      expectation,
    );

  const waitParked = () => waitForParkedGuest(paths);

  return { wait, waitParked, ops, resumedAt, clock, apiCalls: api.calls };
}

test('#waitForGuest sends a parked guest nothing but pings', async () => {
  const ctx = await setupTest('template');
  const ready = await ctx.waitParked();

  expect({
    ops: [...new Set(ctx.ops)],
    marks: Object.keys(ready.timings),
    apiCalls: ctx.apiCalls,
  }).toStrictEqual({ ops: ['ping'], marks: ['parked'], apiCalls: [] });
});

test('#waitForGuest sends a woken guest the resumed message', async () => {
  const ctx = await setupTest('');

  await ctx.wait({ kind: 'wake', hasPageHandler: false });

  expect(ctx.ops).toStrictEqual(['ping', 'resumed']);
});

test('#waitForGuest tells a woken guest the time of its clock', async () => {
  const ctx = await setupTest('');

  await ctx.wait({ kind: 'wake', hasPageHandler: false });

  expect(ctx.resumedAt).toStrictEqual([ctx.clock.now()]);
});
