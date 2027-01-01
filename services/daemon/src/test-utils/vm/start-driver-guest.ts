import { truncateSync, writeFileSync } from 'node:fs';
import {
  FRAME_TYPES,
  OKSchema,
  PingSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { runCommand } from '@impz/process-bun';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { buildHostTapLink } from '../../core/drivers/network/build-host-tap-link';
import { deriveSlotAddress, parseSubnet } from '../../core/drivers/network/derive-slot-address';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import type { createVmFixture } from './create-vm-fixture';

interface Guest extends Readonly<ReturnType<typeof createVmFixture>> {
  readonly stack: AsyncDisposableStack;
  readonly kernel: string;
}

export async function startDriverGuest(guest: Guest) {
  const paths = guest.paths;
  const handle = buildFirecrackerHandle('v_reed');
  const tap = `vm${crypto.randomUUID().slice(0, 8)}`;
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });
  const system = process.env['VM_TEST_SYSTEM'] ?? '';

  await guest.launch(handle.vmId);

  writeFileSync(paths.disk, '');
  truncateSync(paths.disk, 64 * 1024 * 1024);

  if (guest.kernel === '') {
    await startStubAgent(
      paths.vsockSocket,
      (socket, request) => {
        const frame = decodeMessageFrame(RequestSchema, request);

        const response =
          frame.op === 'grow'
            ? encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true })
            : encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
                ok: true,
                version: '0.2.0',
                uptimeMs: 800,
              });

        socket.end(response);
      },
      { stack: guest.stack },
    );
  } else {
    invariant(system, 'the hosted guest needs its system drive');

    await runChecked(['mke2fs', '-q', '-F', '-t', 'ext4', '-b', '4096', paths.disk]);
    await runChecked(['ip', 'tuntap', 'add', 'dev', tap, 'mode', 'tap']);

    guest.stack.defer(() => runChecked(['ip', 'tuntap', 'del', 'dev', tap, 'mode', 'tap']));

    guest.stack.defer(async () => {
      await guest.driver.stop(handle.vmId, { isGraceful: false });
    });

    await runChecked(['ip', 'link', 'set', tap, 'up']);
  }

  await guest.driver.steps.configureBoot(handle, {
    arch: 'x86_64',
    kernelPath: guest.kernel,
    systemDrivePath: system,
    address,
    tap,
    impId: paths.impId,
    hostname: 'reed',
    vcpus: 1,
    memoryMib: 256,
    maxMemoryMib: 384,
    dns: [],
    isIdentityReset: false,
    link: buildHostTapLink(address),
  });

  await guest.driver.resume(handle.vmId);
  await guest.driver.steps.waitForGuest(handle, { kind: 'boot' });
}

async function runChecked(argv: readonly string[]) {
  const result = await runCommand(argv);

  invariant(result.exitCode === 0, result.stderr);
}
