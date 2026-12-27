import { getErrorMessage } from '@impz/shared';
import { createBackgroundWork } from '@zgeoff/std';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildBackoffMs } from '../../platform/process/build-backoff-ms';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSingleFlight } from '../../platform/process/single-flight';
import type { WatchdogAction } from '../vm-config';

const HOUR_MS = 3_600_000;
const FIRST_BACKOFF_MS = 60_000;
const MAX_RECOVERIES_PER_HOUR = 3;

interface AgentWatchdogDeps {
  readonly timeoutMs: number;
  readonly action: WatchdogAction;
  readonly now: () => number;
  readonly confirmSilent: (imp: ImpRecord) => Promise<boolean>;
  readonly recover: (imp: ImpRecord, action: 'restart' | 'snapshot') => Promise<boolean>;
}

export interface AgentWatchdog {
  readonly observe: (imp: ImpRecord, answered: boolean) => void;
  readonly forget: (id: string) => void;
  readonly readSilentSince: (imp: ImpRecord) => Date | null;
  readonly settle: () => Promise<void>;
}

interface Silence {
  readonly sinceMs: number;
  readonly vmId: string | null;
}

export function createAgentWatchdog(deps: AgentWatchdogDeps): AgentWatchdog {
  const silences = new Map<string, Silence>();
  const reported = new Set<string>();
  const capped = new Set<string>();
  const recoveries = new Map<string, number[]>();

  const running = createSingleFlight<void>();

  const background = createBackgroundWork({
    onError: (error, impName) => {
      getImpdLogger('imps')
        .with({ imp: impName })
        .warning('the watchdog check failed: {error}', { error: getErrorMessage(error) });
    },
  });

  const findNextRecovery = (id: string): number | null => {
    const recent = (recoveries.get(id) ?? []).filter((at) => at > deps.now() - HOUR_MS);

    recoveries.set(id, recent);

    const last = recent.at(-1);

    if (last === undefined) {
      return deps.now();
    }

    if (recent.length >= MAX_RECOVERIES_PER_HOUR) {
      return null;
    }

    return (
      last +
      buildBackoffMs(recent.length, { baseMs: FIRST_BACKOFF_MS, capMs: Number.POSITIVE_INFINITY })
    );
  };

  const removeSilence = (id: string): void => {
    silences.delete(id);
    reported.delete(id);
    capped.delete(id);
  };

  const checkSilence = async (imp: ImpRecord, silence: Silence): Promise<void> => {
    const silent = await deps.confirmSilent(imp);

    if (silences.get(imp.id) !== silence) {
      return;
    }

    if (!silent) {
      removeSilence(imp.id);

      return;
    }

    if (!reported.has(imp.id)) {
      reported.add(imp.id);

      const silentS = Math.round((deps.now() - silence.sinceMs) / 1000);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning(
          'the agent has not answered for {silentS}s; its VM still runs (watchdog: {action})',
          {
            silentS: String(silentS),
            action: deps.action,
          },
        );
    }

    if (deps.action === 'report') {
      return;
    }

    const next = findNextRecovery(imp.id);

    if (next === null) {
      if (!capped.has(imp.id)) {
        capped.add(imp.id);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('the watchdog recovered it {recoveries} times this hour; it only reports now', {
            recoveries: String(MAX_RECOVERIES_PER_HOUR),
          });
      }

      return;
    }

    if (deps.now() < next) {
      return;
    }

    const startedAt = deps.now();

    const recovered = await deps.recover(imp, deps.action);

    if (recovered) {
      recoveries.get(imp.id)?.push(startedAt);

      if (silences.get(imp.id) === silence) {
        removeSilence(imp.id);
      }
    }
  };

  return {
    observe: (imp, answered) => {
      if (answered) {
        if (reported.has(imp.id)) {
          getImpdLogger('imps').with({ imp: imp.name }).info('the agent answers again');
        }

        removeSilence(imp.id);

        return;
      }

      const previous = silences.get(imp.id);

      if (previous !== undefined && previous.vmId !== imp.vmId) {
        removeSilence(imp.id);
      }

      const silence = silences.get(imp.id) ?? { sinceMs: deps.now(), vmId: imp.vmId };

      silences.set(imp.id, silence);

      if (deps.now() - silence.sinceMs < deps.timeoutMs || running.findRun(imp.id) !== undefined) {
        return;
      }

      background.run(imp.name, () => running.run(imp.id, () => checkSilence(imp, silence)));
    },

    forget: removeSilence,

    readSilentSince: (imp) => {
      const silence = silences.get(imp.id);

      return silence?.vmId === imp.vmId && reported.has(imp.id) ? new Date(silence.sinceMs) : null;
    },

    settle: () => running.waitForAll(),
  };
}
