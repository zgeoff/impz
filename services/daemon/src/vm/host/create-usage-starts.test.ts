import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { buildImpPaths } from '../storage/build-imp-paths';
import { createUsageStarts } from './create-usage-starts';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-usage-starts-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'imp1');

  mkdirSync(paths.runDir, { recursive: true });

  const groups = createGroupIndex(directory);

  const createStarts = (index = groups) =>
    createUsageStarts({ groups: index, findPaths: (impID) => buildImpPaths(directory, impID) });

  return {
    groups,
    starts: createStarts(),

    // what the next run of impd reads from the same disk
    restart: () => createStarts(createGroupIndex(directory)),
    launch: (vmId: string) => {
      groups.write(paths, {
        impId: 'imp1',
        vmId,
        jailUid: null,
        vmm: { pid: 100, startTicks: 5 },
        jailer: null,
        pageHandler: null,
        apiSocket: paths.apiSocket,
        stage: 'started',
      });
    },
  };
}

test('#read answers null for a VM that nothing counted yet', () => {
  const ctx = setupTest();

  ctx.launch('v_one');

  expect(ctx.starts.read('v_one')).toBeNull();
});

test('#read answers the start of a VM after a restart of impd', () => {
  const ctx = setupTest();

  ctx.launch('v_one');
  ctx.starts.write('imp1', 'v_one', { throttledUsec: 50, rxBytes: 9, txBytes: null });

  expect(ctx.restart().read('v_one')).toStrictEqual({
    throttledUsec: 50,
    rxBytes: 9,
    txBytes: null,
  });
});

test('#write keeps the rest of the record of the VM', () => {
  const ctx = setupTest();

  ctx.launch('v_one');

  const before = ctx.groups.readCurrent('v_one');

  invariant(before);

  ctx.starts.write('imp1', 'v_one', { throttledUsec: 50, rxBytes: 9, txBytes: 4 });

  expect(ctx.groups.readCurrent('v_one')).toStrictEqual({
    ...before,
    usageStart: { throttledUsec: 50, rxBytes: 9, txBytes: 4 },
  });
});

test('#write stores nothing, and says so, when a later VM of the imp has the record', () => {
  const ctx = setupTest();

  ctx.launch('v_one');
  ctx.launch('v_two');

  const isStored = ctx.starts.write('imp1', 'v_one', { throttledUsec: 50, rxBytes: 9, txBytes: 4 });

  expect({ isStored, later: ctx.starts.read('v_two') }).toStrictEqual({
    isStored: false,
    later: null,
  });
});
