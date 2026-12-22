import { expect, test } from 'bun:test';
import { buildStubDial } from '../../test-utils/vm/build-stub-dial';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { dialImpAgent } from './dial-imp-agent';

function setupTest() {
  const dialed: VmHandle[] = [];
  const dial = buildStubDial('reachable');

  const vms = {
    dialAgent: (handle: VmHandle) => {
      dialed.push(handle);

      return dial;
    },
  };

  return { vms, dial, dialed };
}

test('it returns the dial that the runtime gives for the VM of the imp', () => {
  const ctx = setupTest();
  const dial = dialImpAgent(ctx.vms, { name: 'dev', vmId: 'v_abc' });

  expect({ isRuntimeDial: dial === ctx.dial, dialed: ctx.dialed }).toStrictEqual({
    isRuntimeDial: true,
    dialed: [{ vmm: 'firecracker', vmId: 'v_abc' }],
  });
});

test('it refuses a dial for an imp with no VM, and asks the runtime for none', async () => {
  const ctx = setupTest();
  const dial = dialImpAgent(ctx.vms, { name: 'dev', vmId: null });

  await expect(dial.connect(1024)).rejects.toThrowWithMessage(Error, 'dev has no VM to dial');

  expect(ctx.dialed).toStrictEqual([]);
});
