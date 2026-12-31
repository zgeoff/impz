import { toTagged } from '@zgeoff/std';
import { buildArtifactID } from '../core/files/artifacts/build-artifact-id';
import type { Files } from '../core/files/types';
import { withRefusal } from '../core/fits/with-refusal';
import type { FilesID, Log } from '../core/tables/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../vm/imps-contract/vm-handle';
import type { HeldImp } from './create-parts';
import type { WatchdogPorts } from './types';

export function buildWatchdogDrivers(ports: WatchdogPorts) {
  const readRuntime = ports.readRuntime;
  const listFiles: Files['listFiles'] = (filter, trx) => ports.readFiles().listFiles(filter, trx);

  return {
    log: (name: string): Pick<Log, 'info' | 'warn'> => {
      const logger = getImpdLogger('imps').with({ imp: name });

      return {
        info: (message, fields) => {
          logger.info(message, fields ?? {});
        },
        warn: (message, fields) => {
          logger.warning(message, fields ?? {});
        },
      };
    },
    listFiles,
    probeAgent: (vmId: string | null, limitMs: number): Promise<boolean> =>
      vmId === null
        ? Promise.resolve(false)
        : readRuntime().probeAgent(buildFirecrackerHandle(vmId), limitMs),
    probeHeld: (id: string): boolean => readRuntime().isImpBusy(id),
    probeKernelFault: (): boolean => readRuntime().readRebootReason() !== null,
    tryWithRunning: async (
      id: string,
      work: (held: HeldImp) => Promise<boolean>,
    ): Promise<boolean> => {
      const runtime = readRuntime();

      const result = await runtime.tryWithImp(id, (imp) => {
        if (imp?.state !== 'running') {
          return Promise.resolve(false);
        }

        return work({
          id: imp.id,
          name: imp.name,
          vmId: imp.vmId,
          capture: (hold) =>
            withRefusal(async () => {
              const filesID = buildArtifactID('watchdog', ports.now());

              const memoryID = await ports.readCapture()(imp, {
                id: filesID,
                kind: 'watchdog',
                isHidden: true,
                holds: [{ holder: hold.holder, label: hold.label ?? null }],
                principal: 'impd',
                trigger: 'watchdog capture',
              });

              return { id: toTagged<FilesID>(filesID), memoryID: toTagged<FilesID>(memoryID) };
            }),
          restart: () => runtime.startRestart(imp),
        });
      });

      return result.ran && result.value;
    },
  };
}
