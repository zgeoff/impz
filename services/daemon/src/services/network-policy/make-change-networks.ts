import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';

// null when everything is put back, else what stays changed
type Undone = string | Refused | null;

export interface NetworkChange<T> {
  // a refused write changes nothing
  readonly write: () => Promise<T | Refused>;
  readonly undo: (written: T) => Promise<Undone>;
}

interface ChangeNetworksDeps {
  readonly mutex: KeyedMutex;

  // answers why the table isn't in force, or null when it is
  readonly tryApply: () => Promise<string | null>;
  readonly runOwed: () => Promise<unknown>;
}

export function makeChangeNetworks(
  deps: ChangeNetworksDeps,
): <T>(change: NetworkChange<T>) => Promise<T | Refused> {
  return (change) =>
    deps.mutex.runExclusive('policy', async () => {
      const result = await change.write();

      if (isRefused(result)) {
        return result;
      }

      const why = await deps.tryApply();

      if (why === null) {
        await deps.runOwed();

        return result;
      }

      const kept = await tryUndo(() => change.undo(result));
      const again = await deps.tryApply();

      if (again !== null) {
        return buildRefused(
          'POLICY_NOT_IN_FORCE',
          `${kept ?? 'the change was put back'}, and the rules are tried again every 30 s: ${again}`,
        );
      }

      await deps.runOwed();

      return kept === null
        ? buildRefused('FIREWALL_REFUSED', `nothing changed: ${why}`)
        : buildRefused('POLICY_NOT_IN_FORCE', `${kept}: ${why}`);
    });
}

async function tryUndo(undo: () => Promise<Undone>): Promise<string | null> {
  const settled = await toSettledResult(undo());

  const kept =
    settled.status === 'rejected'
      ? `the change stays (${getErrorMessage(settled.reason)})`
      : describeKept(settled.value);

  if (kept !== null) {
    getImpdLogger('egress').warning('undoing a network change: {error}', { error: kept });
  }

  return kept;
}

function describeKept(undone: Undone): string | null {
  return isRefused(undone) ? `the change stays (${undone.message})` : undone;
}
