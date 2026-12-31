import type { Log } from '../core/tables/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../vm/imps-contract/vm-handle';
import type { WatchdogRuntime } from './types';

interface RunningImp {
  readonly name: string;
  readonly vmId: string | null;
  readonly restart: (action: 'restart' | 'snapshot') => Promise<void>;
}

export function buildWatchdogDrivers(readRuntime: () => WatchdogRuntime) {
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
    probeAgent: (vmId: string | null, limitMs: number): Promise<boolean> =>
      vmId === null
        ? Promise.resolve(false)
        : readRuntime().probeAgent(buildFirecrackerHandle(vmId), limitMs),
    probeHeld: (id: string): boolean => readRuntime().isImpBusy(id),
    probeKernelFault: (): boolean => readRuntime().readRebootReason() !== null,
    tryWithRunning: async (
      id: string,
      work: (held: RunningImp) => Promise<boolean>,
    ): Promise<boolean> => {
      const runtime = readRuntime();

      const result = await runtime.tryWithImp(id, (imp) =>
        imp?.state === 'running'
          ? work({
              name: imp.name,
              vmId: imp.vmId,
              restart: (action) => runtime.startRestart(imp, action),
            })
          : Promise.resolve(false),
      );

      return result.ran && result.value;
    },
  };
}
