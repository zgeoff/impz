import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import { toTagged } from '@zgeoff/std';
import type { HeldCaptureRequest } from '../core/capture/create-held-capture';
import type { VmDriver } from '../core/drivers/vm/types';
import { buildFirecrackerHandle } from '../core/drivers/vm/vm-handle';
import { buildArtifactID } from '../core/files/artifacts/build-artifact-id';
import type { Files } from '../core/files/types';
import { withRefusal } from '../core/fits/with-refusal';
import type { FilesID, Log } from '../core/tables/types';
import type { HeldImp } from '../core/turns/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { HeldImp as WatchedImp } from './create-parts';

interface WatchdogPorts {
  readonly now: () => number;
  readonly runtime: {
    readonly probeAgent: VmDriver['probeAgent'];
    readonly isImpBusy: (id: string) => boolean;
    readonly readRebootReason: () => string | null;
    readonly tryWithImp: <T>(
      id: string,
      work: (imp: HeldImp | undefined) => Promise<T>,
    ) => Promise<TryResult<T>>;
    readonly startRestart: (imp: HeldImp) => Promise<void>;
  };
  readonly files: Pick<Files, 'listFiles'>;

  // returns the ID of the saved memory
  readonly captureDiagnosis: (imp: HeldImp, request: HeldCaptureRequest) => Promise<string>;
}

export function buildWatchdogDrivers(ports: WatchdogPorts) {
  const runtime = ports.runtime;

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
    listFiles: ports.files.listFiles,
    probeAgent: (vmId: string | null, limitMs: number): Promise<boolean> =>
      vmId === null
        ? Promise.resolve(false)
        : runtime.probeAgent(buildFirecrackerHandle(vmId), limitMs),
    probeHeld: (id: string): boolean => runtime.isImpBusy(id),
    probeKernelFault: (): boolean => runtime.readRebootReason() !== null,
    tryWithRunning: async (
      id: string,
      work: (held: WatchedImp) => Promise<boolean>,
    ): Promise<boolean> => {
      const result = await runtime.tryWithImp(id, (imp) => {
        if (imp?.state !== 'running') {
          return Promise.resolve(false);
        }

        return work({
          id: imp.id,
          name: imp.name,
          vmID: imp.vmID,
          capture: (hold) =>
            withRefusal(async () => {
              const filesID = buildArtifactID('watchdog', ports.now());

              const memoryID = await ports.captureDiagnosis(imp, {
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
