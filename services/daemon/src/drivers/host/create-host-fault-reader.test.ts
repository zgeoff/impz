import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';
import { createHostFaultReader } from './create-host-fault-reader';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'host-fault-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const taint = join(directory, 'taint');
  const boot = join(directory, 'boot');
  const kmsgPath = join(directory, 'messages');
  const pidNamespacePath = join(directory, 'namespace');

  symlinkSync('pid:[4026531836]', pidNamespacePath);

  const createReader = () =>
    createHostFaultReader(
      createKernelOopsWatch(taint, () => 100, boot, { kmsgPath, pidNamespacePath }),
    );

  return { taint, boot, kmsgPath, createReader };
}

test('it keeps the sampled VM identity when the kernel log disappears before the commit', () => {
  const ctx = setupTest();
  const reader = ctx.createReader();

  writeFileSync(ctx.taint, '128');

  writeFileSync(
    ctx.kmsgPath,
    '4,20,300,-;Oops: 0000 [#1] SMP\n4,21,301,-;CPU: 1 PID: 72 Comm: worker\n',
  );

  reader.kernelOops.sampleOopsOwners?.((thread) => (thread === 72 ? ['v_twigs'] : []));
  rmSync(ctx.kmsgPath);

  expect(reader.kernelOops.readOopsOwners(() => [])).toStrictEqual(new Set(['v_twigs']));
});

test('it reports unknown ownership for a fault with no surviving log', () => {
  const ctx = setupTest();
  const reader = ctx.createReader();

  writeFileSync(ctx.taint, '128');
  reader.kernelOops.sampleOopsOwners?.(() => []);
  expect(reader.driver.readKernelFault()).toStrictEqual({ vmIDs: 'unknown' });
});

test('it distinguishes a missing boot ID from an observed reboot', () => {
  const ctx = setupTest();
  const reader = ctx.createReader();
  const missing = reader.kernelOops.readCurrentBootId();

  writeFileSync(ctx.boot, '912d07d9-767f-4ee8-9718-8202939a3ee7');

  const before = reader.driver.readBootID();

  writeFileSync(ctx.boot, '19657661-c8c0-42d3-a0f9-32f46019fc3b');

  expect([missing, before, ctx.createReader().driver.readBootID()]).toStrictEqual([
    null,
    '912d07d9-767f-4ee8-9718-8202939a3ee7',
    '19657661-c8c0-42d3-a0f9-32f46019fc3b',
  ]);
});

test('it reads the taint flag separately from a missing fault sample', () => {
  const ctx = setupTest();
  const reader = ctx.createReader();
  const missing = reader.driver.readFlag();

  writeFileSync(ctx.taint, '0');

  const clear = reader.driver.readFlag();

  writeFileSync(ctx.taint, '128');

  const set = reader.driver.readFlag();

  expect([missing, clear, set, reader.driver.readKernelFault()]).toStrictEqual([
    'unknown',
    'clear',
    'set',
    null,
  ]);
});
