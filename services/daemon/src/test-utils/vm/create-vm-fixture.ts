import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import { createVmDriver } from '../../drivers/vm/create-vm-driver';
import type { GroupIndex } from '../../vm/backends/firecracker/create-group-index';
import { createGroupIndex } from '../../vm/backends/firecracker/create-group-index';
import { createJails } from '../../vm/backends/firecracker/create-jails';
import { createFirecrackerClient } from '../../vm/backends/firecracker/firecracker-client';
import type { VmRunner } from '../../vm/backends/firecracker/vm-runner';
import { createVmRunner } from '../../vm/backends/firecracker/vm-runner';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { buildStubJails } from './build-stub-jails';
import { buildTestVmPaths } from './build-test-vm-paths';
import type { VM_CALLS } from './vm-calls';

interface Cut {
  readonly call: keyof typeof VM_CALLS;
  readonly moment: string;
}

export function createVmFixture(dataDir: string, kernel: string, cut?: Readonly<Cut>) {
  const interrupt = (call: keyof typeof VM_CALLS, moment: string) => {
    if (cut?.call === call && cut.moment === moment) {
      process.kill(process.pid, 'SIGKILL');
    }
  };

  const runEffect = async <T>(call: keyof typeof VM_CALLS, run: () => Promise<T>) => {
    interrupt(call, 'before');

    const result = await run();

    interrupt(call, 'after');

    return result;
  };

  const index = createGroupIndex(dataDir);
  let spawned = false;

  const groups: GroupIndex = {
    ...index,
    write: (files, record) => {
      if (record.vmm !== null && record.stage === undefined) {
        interrupt('launch', 'spawned');

        spawned = true;
      }

      if (record.stage === 'started') {
        interrupt('resume', 'resumed');
      }

      index.write(files, record);

      if (record.vmm === null) {
        interrupt('launch', 'before');
      } else if (record.stage === 'launched') {
        interrupt('launch', 'after');
      }
    },
  };

  const findVmPaths = (impId: string) => buildTestVmPaths(dataDir, impId);
  const paths = findVmPaths('reed');
  const firecrackerBin = '/usr/local/bin/firecracker';

  const jails =
    kernel === ''
      ? buildStubJails({
          argv: [
            'bash',
            '-c',
            'exec -a firecracker "$@"',
            'stub',
            process.execPath,
            join(import.meta.dir, 'run-stub-firecracker.ts'),
            '--api-sock',
            paths.apiSocket,
            join(dataDir, 'calls'),
            'none',
            'lines',
            'none',
          ],
        }).jails
      : createJails({
          jailerBin: 'jailer',
          firecrackerBin,
          chrootBase: join(dataDir, 'jails'),
          run: runCommand,
        });

  const real = createVmRunner(jails, {
    createClient: (socket, timeouts) => {
      const client = createFirecrackerClient(fetch, socket, timeouts);

      return {
        ...client,
        pause: () => runEffect('pause', client.pause),
        resume: () => runEffect('resume', client.resume),
        readInstanceState: () => runEffect('inspect', client.readInstanceState),
      };
    },
    groups,
    run: runCommand,
    spawn: Bun.spawn,
    clock: {
      ...systemClock,
      now: () => {
        if (spawned) {
          interrupt('launch', 'recorded');
        }

        return systemClock.now();
      },
    },
    readFile: readFileSync,
    fetch,
  });

  const runner: VmRunner = {
    ...real,
    listVms: (strict) => {
      const call = cut?.call === 'listMemoryVMs' ? 'listMemoryVMs' : 'listVMs';

      interrupt(call, 'before');

      const found = real.listVms(strict);

      interrupt(call, 'after');

      return found;
    },
    growDrive: (...args) => runEffect('growDisk', () => real.growDrive(...args)),
    readGuestMemory: (...args) => runEffect('readGuestMemory', () => real.readGuestMemory(...args)),
    requestPluggedMib: (...args) =>
      runEffect('requestPluggedMib', () => real.requestPluggedMib(...args)),
    stopVm: (...args) => runEffect('stop', () => real.stopVm(...args)),
  };

  const createDriver = (changes: Partial<VmRunner>) =>
    createVmDriver(
      {
        groups,
        dataDir,
        runner: { ...runner, ...changes },
        clock: systemClock,
        findVmPaths,
        prepareLaunchPaths: (id) => {
          const found = findVmPaths(id);

          mkdirSync(found.runDir, { recursive: true });

          return found;
        },
      },
      () => Promise.reject(new Error('this fixture builds no template')),
    );

  const driver = createDriver({});
  const api = createFirecrackerClient(fetch, paths.apiSocket);

  const launch = (vmId: string) =>
    driver.steps.launch({
      vmId,
      impId: paths.impId,
      purpose: 'boot',
      firecrackerBin,
      cgroup: null,
      jail: kernel === '' ? { uid: 900_000, gid: 900_000 } : null,
      readOnlyFiles: [],
      hasPageHandler: false,
    });

  const start = async () => {
    await launch('v_reed');

    writeFileSync(paths.disk, Buffer.alloc(1024 * 1024));

    await api.putDrive({
      driveId: 'data',
      pathOnHost: paths.disk,
      isRootDevice: false,
      isReadOnly: false,
    });

    await api.putMachineConfig({ vcpuCount: 1, memSizeMib: 128, hugePages: 'None' });

    await api.putBootSource({
      kernelImagePath: kernel,
      bootArgs: 'console=ttyS0 reboot=k panic=0 root=/dev/vdb rootwait',
    });

    await driver.resume('v_reed');
  };

  const dialAgent = (dial: AgentDial): AgentDial => ({
    connect: (port, signal) => runEffect('dialAgent', () => dial.connect(port, signal)),
  });

  return { driver, paths, launch, start, api, groups, createDriver, runner, dialAgent };
}
