import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import { createAgentWatchdog } from './create-agent-watchdog';
import { createHostFaultWarnings } from './create-host-fault-warnings';
import type { HostFaultWarningsDeps } from './create-host-fault-warnings';
import { createWatchdogFields } from './create-watchdog-fields';
import type { WatchdogFieldsDeps } from './create-watchdog-fields';
import { createWatchdogFiles } from './create-watchdog-files';
import type { WatchdogFilesDeps } from './create-watchdog-files';
import type { WatchdogSettings } from './read-watchdog-config';
import type { HeldImp, WatchedImp } from './types';

const CONFIRM_MS = 5000;
const RECHECK_MS = 1000;

interface WatchdogDeps extends HostFaultWarningsDeps, WatchdogFilesDeps {
  readonly settings: WatchdogSettings;
  readonly now: () => number;
  readonly readViewImps: WatchdogFieldsDeps['readImps'];

  // one ping: false when the agent gives no answer in time, or the imp has no VM
  readonly probeAgent: (vmID: string | null, limitMs: number) => Promise<boolean>;

  // whether somebody has the imp's turn now
  readonly probeHeld: (id: string) => boolean;

  // whether the host's kernel had a fault since it booted, with or without an imp in it
  readonly probeKernelFault: () => boolean;

  // Never waits. Runs the work with the imp held, and answers false without it when somebody else
  // has the imp or it doesn't run.
  readonly tryWithRunning: (
    id: string,
    work: (held: HeldImp) => Promise<boolean>,
  ) => Promise<boolean>;
}

interface Seen {
  readonly kind: 'answered' | 'silent' | 'skipped';
}

export function createWatchdog(deps: WatchdogDeps) {
  const kept = createWatchdogFiles(deps);

  const agents = createAgentWatchdog({
    timeoutMs: deps.settings.watchdogTimeoutS * 1000,
    action: deps.settings.watchdogAction,
    now: deps.now,
    log: deps.log,
    confirmSilent: async (imp) => {
      if (deps.probeHeld(imp.id)) {
        return false;
      }

      const answered = await deps.probeAgent(imp.vmID, CONFIRM_MS);

      return !answered && !deps.probeHeld(imp.id);
    },
    recover: (imp) =>
      deps.tryWithRunning(imp.id, async (held) => {
        if (held.vmID !== imp.vmID) {
          return false;
        }

        const answered = await deps.probeAgent(held.vmID, RECHECK_MS);

        if (answered) {
          deps.log(held.name).info('its agent answers again; the watchdog stands down');

          return false;
        }

        if (deps.settings.watchdogAction === 'snapshot') {
          await kept.keepMemory(held);
        }

        try {
          await held.restart();
        } catch (error) {
          deps.log(held.name).warn('the watchdog restart failed: {error}', {
            error: getErrorMessage(error),
          });
        }

        return true;
      }),
  });

  return {
    name: 'watchdog' as const,
    ...createHostFaultWarnings(deps),
    listGauges: () => [
      { metric: 'imp.host.reboot_needed', value: deps.probeKernelFault() ? 1 : 0, labels: {} },
    ],
    follow: (imp: WatchedImp, seen: Seen) => {
      match(seen.kind)
        .with('answered', () => {
          agents.observe(imp, true);
        })
        .with('silent', () => {
          agents.observe(imp, false);
        })
        .with('skipped', () => {
          agents.forget(imp.id);
        })
        .exhaustive();
    },
    forget: agents.forget,
    settle: agents.settle,
    hooks: kept.hooks,
    impFields: createWatchdogFields({
      readKept: kept.readKept,
      readSilentSince: agents.readSilentSince,
      readImps: deps.readViewImps,
    }),
  };
}
