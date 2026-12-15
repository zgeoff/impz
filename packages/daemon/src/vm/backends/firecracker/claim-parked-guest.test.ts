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
import { makeRecordingFirecrackerClient } from '../../../test-utils/vm/make-recording-firecracker-client';
import { startStubFirecrackerApi } from '../../../test-utils/vm/start-stub-firecracker-api';
import { claimParkedGuest } from './claim-parked-guest';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-claim-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'i1');
  const events: string[] = [];
  const claimedAt: (number | undefined)[] = [];
  const clock = createFakeClock({ startMs: 1_700_000_000_000 });

  mkdirSync(paths.runDir, { recursive: true });
  startStubFirecrackerApi(paths.apiSocket);

  await startStubAgent(paths.vsockSocket, (socket, request) => {
    const decoded = decodeMessageFrame(RequestSchema, request);

    if (decoded.op === 'claim') {
      events.push('claim');
      claimedAt.push(decoded.claim?.unixMs);
    }

    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
        ok: true,
        version: '0.1.0',
        uptimeMs: 1,
      }),
    );
  });

  const claim = (jailUid: number | null) =>
    claimParkedGuest(
      {
        createClient: makeRecordingFirecrackerClient(events),
        clock,
        jails: {
          setupDiskOwner: (_paths, user) => {
            events.push(`own ${user.uid}`);
          },
        },
      },
      { jailUid },
      paths,
      {
        claim: {
          id: 'i1',
          hostname: 'alpha',
          ip: '10.100.0.2',
          gw: '10.100.0.1',
          ip6: null,
          gw6: null,
          dns: ['1.1.1.1'],
          mac: '06:00:0a:64:00:02',
          seed: new Uint8Array(32),
          isIdentityReset: false,
        },
        diskPath: paths.disk,
        diskBytes: 1024,
      },
    );

  return { claim, claimedAt, clock, events, paths };
}

test('#claimParkedGuest owns the disk of a jailed guest, then patches the drive, then claims', async () => {
  const ctx = await setupTest();

  await ctx.claim(900_001);

  expect(ctx.events).toStrictEqual(['own 900001', `${ctx.paths.apiSocket} patchDrive`, 'claim']);
});

test('#claimParkedGuest owns no disk for a guest that runs as root', async () => {
  const ctx = await setupTest();

  await ctx.claim(null);

  expect(ctx.events).toStrictEqual([`${ctx.paths.apiSocket} patchDrive`, 'claim']);
});

test('#claimParkedGuest marks the patch and the claim', async () => {
  const ctx = await setupTest();
  const marks = await ctx.claim(null);

  expect(Object.keys(marks)).toStrictEqual(['patch', 'claim']);
});

test('#claimParkedGuest sends the time of its clock as the guest clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(2500);

  await ctx.claim(null);

  expect(ctx.claimedAt).toStrictEqual([1_700_000_002_500]);
});
