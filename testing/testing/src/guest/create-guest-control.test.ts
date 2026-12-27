import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestSchema, decodeJsonPayload, decodeMessageFrame } from '@impz/agent-protocol';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { readGuestReply } from '../test-utils/read-guest-reply';
import { createGuestControl } from './create-guest-control';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'control-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const paths = buildTestVmPaths(directory, 'imp-1');
  const fake = buildStubVmm();
  const runner = fake.startGeneration();
  const clock = { nowMs: 0 };
  const endOldBoot = mock<() => void>();
  const control = createGuestControl({ readClock: () => clock.nowMs, endOldBoot });

  fake.hooks.onUp = async (vm) => {
    control.startOnVm(vm);

    await startStubAgent(vm.vsockSocket, (socket, first) => {
      control.handleRequest(socket, decodeMessageFrame(RequestSchema, first));
    });
  };

  await runner.launch({
    vmId: 'v_booted',
    paths,
    firecrackerBin: '/usr/bin/firecracker',
    cgroup: null,
    jail: null,
    readOnlyFiles: [],
    hasPageHandler: false,
    purpose: 'boot',
  });

  const readReply = async (request: Parameters<typeof readGuestReply>[1]) => {
    const frame = await readGuestReply(paths.vsockSocket, request);

    return decodeJsonPayload(frame);
  };

  return { fake, runner, paths, clock, endOldBoot, readReply };
}

test.each([{ op: 'freeze' }, { op: 'grow', diskBytes: 4096 }])(
  'it refuses $op while the filesystem is frozen',
  async (request) => {
    const ctx = await setupTest();

    await ctx.readReply({ op: 'freeze' });

    const reply = await ctx.readReply(request);

    expect({ reply, grows: ctx.fake.grows }).toStrictEqual({
      reply: { error: { code: 'FROZEN', message: 'the root filesystem is already frozen' } },
      grows: [],
    });
  },
);

test('it refuses a resize through the VM runner while the guest is frozen', async () => {
  const ctx = await setupTest();

  await ctx.readReply({ op: 'freeze' });

  await expect(ctx.runner.growDrive(ctx.paths, 4096)).rejects.toMatchObject({ code: 'FROZEN' });
});

test('it lets the guest grow its disk after an explicit thaw', async () => {
  const ctx = await setupTest();

  await ctx.readReply({ op: 'freeze' });
  await ctx.readReply({ op: 'thaw' });

  const reply = await ctx.readReply({ op: 'grow', diskBytes: 4096 });

  expect({ reply, grows: ctx.fake.grows }).toStrictEqual({
    reply: { ok: true },
    grows: [{ disk: ctx.paths.disk, diskBytes: 4096 }],
  });
});

test.each([
  { timeoutMs: 0, elapsedMs: 30_000 },
  { timeoutMs: 42, elapsedMs: 42 },
])('it thaws automatically after $elapsedMs ms', async (row) => {
  const ctx = await setupTest();

  await ctx.readReply({ op: 'freeze', timeoutMs: row.timeoutMs });

  ctx.clock.nowMs += row.elapsedMs;

  const reply = await ctx.readReply({ op: 'freeze' });

  expect(reply).toStrictEqual({ ok: true });
});

test.each([
  { op: 'grow', message: 'disk_bytes is required' },
  { op: 'resumed', message: 'unix_ms is required' },
  { op: 'reidentify', message: 'reidentify needs a claim_id' },
])('it refuses $op without its required input', async (row) => {
  const ctx = await setupTest();
  const reply = await ctx.readReply({ op: row.op });

  expect(reply).toStrictEqual({ error: { code: 'BAD_REQUEST', message: row.message } });
});

test('it acknowledges a resume with the host time', async () => {
  const ctx = await setupTest();
  const reply = await ctx.readReply({ op: 'resumed', unixMs: 1234 });

  expect(reply).toStrictEqual({ ok: true });
});

test('it refuses a template claim on a serving guest', async () => {
  const ctx = await setupTest();
  const reply = await ctx.readReply({ op: 'claim' });

  expect(reply).toStrictEqual({
    error: { code: 'UNKNOWN_OP', message: 'unknown op claim' },
  });
});

test('it acknowledges shutdown before ending the VM', async () => {
  const ctx = await setupTest();
  const reply = await ctx.readReply({ op: 'shutdown' });

  expect({ reply, alive: ctx.fake.alive.size }).toStrictEqual({ reply: { ok: true }, alive: 0 });
});

test.each([
  { hostname: 'two words', machineId: 'ab'.repeat(16), bytes: 32, field: 'hostname' },
  { hostname: 'desk', machineId: 'AA'.repeat(16), bytes: 32, field: 'machine_id' },
  { hostname: 'desk', machineId: 'ab'.repeat(16), bytes: 31, field: 'seed' },
])('it rejects an invalid $field before ending the old boot', async (row) => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.22.0';

  const reply = await ctx.readReply({
    op: 'reidentify',
    reidentify: {
      claimId: 'first',
      hostname: row.hostname,
      machineId: row.machineId,
      seed: new Uint8Array(row.bytes),
    },
  });

  expect(reply).toStrictEqual({
    error: { code: 'BAD_REQUEST', message: expect.stringContaining(row.field) },
  });

  expect(ctx.endOldBoot).not.toHaveBeenCalled();
});

test('it refuses reidentification on an older agent', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.21.0';

  const reply = await ctx.readReply({
    op: 'reidentify',
    reidentify: {
      claimId: 'first',
      hostname: 'desk',
      machineId: 'ab'.repeat(16),
      seed: new Uint8Array(32),
    },
  });

  expect(reply).toStrictEqual({ error: { code: 'UNKNOWN_OP', message: 'unknown op reidentify' } });
});

test('it ends old guest processes when the VM runner sends a new identity', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.22.0';

  await ctx.runner.reidentifyGuest(ctx.paths, {
    claimId: 'new-boot',
    hostname: 'studio',
    machineId: 'af'.repeat(16),
    seed: new Uint8Array(32),
    isHostKeyReset: true,
  });

  expect(ctx.endOldBoot).toHaveBeenCalledTimes(1);
});

test('it answers a repeated claim through the VM runner without ending the boot twice', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.22.0';

  const identity = {
    claimId: 'first',
    hostname: 'desk',
    machineId: 'ab'.repeat(16),
    seed: new Uint8Array(32),
  };

  const reply = await ctx.readReply({ op: 'reidentify', reidentify: identity });

  const repeat = await ctx.runner.reidentifyGuest(ctx.paths, {
    ...identity,
    isHostKeyReset: false,
  });

  expect({ reply, repeat, runs: ctx.fake.identityRuns }).toStrictEqual({
    reply: { boot_id: '00000000-0000-4000-9000-000000000001' },
    repeat: {
      answeredBootId: '00000000-0000-4000-9000-000000000001',
      pingedBootId: '00000000-0000-4000-9000-000000000001',
    },
    runs: ['first'],
  });

  expect(ctx.endOldBoot).toHaveBeenCalledTimes(1);
});
