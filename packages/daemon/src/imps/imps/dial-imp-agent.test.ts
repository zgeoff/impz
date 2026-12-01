import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { buildStubExecAgent } from '../../test-utils/vm/build-stub-exec-agent';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { dialImpAgent } from './dial-imp-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'dial-imp-agent-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const server = await startStubAgent(join(directory, 'v.sock'), buildStubExecAgent().readFrame);

  stack.defer(() => {
    server.close();
  });

  const dialed: VmHandle[] = [];

  const vms = {
    dialAgent: (handle: VmHandle) => {
      dialed.push(handle);

      return dialStubAgent(join(directory, 'v.sock'));
    },
  };

  return { vms, dialed };
}

test('it runs an exec through the dial that the runtime gives for the VM of the imp', async () => {
  const ctx = await setupTest();

  const dial = dialImpAgent(ctx.vms, { name: 'dev', vmId: 'v_abc' });

  const stream = await openExecStream(dial, { argv: ['fail'], tty: false });
  const events = await Array.fromAsync(stream.events());

  expect({ dialed: ctx.dialed, exit: events.at(-1) }).toStrictEqual({
    dialed: [{ vmm: 'firecracker', vmId: 'v_abc' }],
    exit: { type: 'exit', code: 3, signal: 0 },
  });
});

test('it refuses a dial for an imp with no VM, and asks the runtime for none', async () => {
  const ctx = await setupTest();

  const dial = dialImpAgent(ctx.vms, { name: 'dev', vmId: null });

  expect(dial.connect(1024)).rejects.toThrowWithMessage(Error, 'dev has no VM to dial');
  expect(ctx.dialed).toStrictEqual([]);
});
