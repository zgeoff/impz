import { getErrorMessage } from '@impz/shared';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';
import type { NetworkMember } from './types';

export interface NetworkChange<T> {
  // a refused write changes nothing
  readonly write: () => Promise<T | Refused>;
  readonly undo: (written: T) => Promise<Refused | null>;
}

interface ChangeNetworksDeps {
  readonly mutex: KeyedMutex;
  readonly applyTable: () => Promise<void>;
  readonly tryApplyTable: () => Promise<void>;
  readonly flushPair: (first: string, second: string) => Promise<void>;

  readonly readMembers: () => readonly NetworkMember[];
}

export function makeChangeNetworks(
  deps: ChangeNetworksDeps,
): <T>(change: NetworkChange<T>) => Promise<T | Refused> {
  return (change) =>
    deps.mutex.runExclusive('policy', async () => {
      const before = listPeerPairs(deps.readMembers());

      const result = await change.write();

      if (isRefused(result)) {
        return result;
      }

      try {
        await deps.applyTable();
      } catch (error) {
        const undone = await tryUndo(() => change.undo(result));

        await deps.tryApplyTable();

        if (!undone) {
          throw new Error(
            `${getErrorMessage(error)}; the network change could not be undone and may have applied`,
            { cause: error },
          );
        }

        throw error;
      }

      const after = listPeerPairs(deps.readMembers());

      for (const pair of before) {
        if (!after.has(pair)) {
          const [first = '', second = ''] = pair.split(' ');

          try {
            await deps.flushPair(first, second);
          } catch (error) {
            getImpdLogger('egress').warning('{pair}: {error}', {
              pair,
              error: getErrorMessage(error),
            });
          }
        }
      }

      return result;
    });
}

function listPeerPairs(members: readonly NetworkMember[]): Set<string> {
  const pairs = new Set<string>();

  for (const group of Map.groupBy(members, (member) => member.network).values()) {
    for (const first of group) {
      for (const second of group) {
        if (first.guestIp < second.guestIp) {
          pairs.add(`${first.guestIp} ${second.guestIp}`);
        }
      }
    }
  }

  return pairs;
}

async function tryUndo(undo: () => Promise<Refused | null>): Promise<boolean> {
  for (const attempt of [1, 2]) {
    const failure = await readFailure(undo);

    if (failure === null) {
      return true;
    }

    getImpdLogger('egress').warning('undoing a network change (try {attempt}): {error}', {
      attempt: String(attempt),
      error: failure,
    });
  }

  return false;
}

async function readFailure(undo: () => Promise<Refused | null>): Promise<string | null> {
  try {
    const refused = await undo();

    return refused === null ? null : refused.message;
  } catch (error) {
    return getErrorMessage(error);
  }
}
