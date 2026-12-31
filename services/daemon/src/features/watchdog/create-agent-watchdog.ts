import { getErrorMessage } from '@impz/shared';
import { createBackgroundWork } from '@zgeoff/std';
import type { WatchdogSettings } from './read-watchdog-config';
import type { LogForImp, Recovery, WatchedImp } from './types';

const HOUR_MS = 3_600_000;
const FIRST_BACKOFF_MS = 60_000;
const MAX_RECOVERIES_PER_HOUR = 3;

interface AgentWatchdogDeps {
  readonly timeoutMs: number;
  readonly action: WatchdogSettings['watchdogAction'];
  readonly now: () => number;
  readonly log: LogForImp;
  readonly confirmSilent: (imp: WatchedImp) => Promise<boolean>;
  readonly recover: (imp: WatchedImp, action: Recovery) => Promise<boolean>;
}

interface AgentWatchdog {
  readonly observe: (imp: WatchedImp, answered: boolean) => void;
  readonly forget: (id: string) => void;
  readonly readSilentSince: (imp: Pick<WatchedImp, 'id' | 'vmId'>) => Date | null;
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

  // the check under way for each imp, never two at once
  const checks = new Map<string, Promise<void>>();

  const background = createBackgroundWork({
    onError: (error, impName) => {
      deps.log(impName).warn('the watchdog check failed: {error}', {
        error: getErrorMessage(error),
      });
    },
  });

  const resolveNextRecovery = (id: string): number | null => {
    const recent = (recoveries.get(id) ?? []).filter((at) => at > deps.now() - HOUR_MS);

    recoveries.set(id, recent);

    const last = recent.at(-1);

    if (last === undefined) {
      return deps.now();
    }

    if (recent.length >= MAX_RECOVERIES_PER_HOUR) {
      return null;
    }

    return last + FIRST_BACKOFF_MS * 2 ** (recent.length - 1);
  };

  const removeSilence = (id: string): void => {
    silences.delete(id);
    reported.delete(id);
    capped.delete(id);
  };

  const checkSilence = async (imp: WatchedImp, silence: Silence): Promise<void> => {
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

      deps
        .log(imp.name)
        .warn('the agent has not answered for {silentS}s; its VM still runs (watchdog: {action})', {
          silentS: String(silentS),
          action: deps.action,
        });
    }

    if (deps.action === 'report') {
      return;
    }

    const next = resolveNextRecovery(imp.id);

    if (next === null) {
      if (!capped.has(imp.id)) {
        capped.add(imp.id);

        deps
          .log(imp.name)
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

  const runCheck = async (imp: WatchedImp, silence: Silence): Promise<void> => {
    const ended = Promise.withResolvers<void>();

    checks.set(imp.id, ended.promise);

    try {
      await checkSilence(imp, silence);
    } finally {
      checks.delete(imp.id);
      ended.resolve();
    }
  };

  return {
    observe: (imp, answered) => {
      if (answered) {
        if (reported.has(imp.id)) {
          deps.log(imp.name).info('the agent answers again');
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

      if (deps.now() - silence.sinceMs < deps.timeoutMs || checks.has(imp.id)) {
        return;
      }

      background.run(imp.name, () => runCheck(imp, silence));
    },

    forget: removeSilence,

    readSilentSince: (imp) => {
      const silence = silences.get(imp.id);

      return silence?.vmId === imp.vmId && reported.has(imp.id) ? new Date(silence.sinceMs) : null;
    },

    settle: async () => {
      await Promise.all(checks.values());
    },
  };
}
