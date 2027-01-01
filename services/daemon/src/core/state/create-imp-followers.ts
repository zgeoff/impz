import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { getErrorMessage } from '@impz/shared';
import { observeImpWrites } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { copyClaimKey } from '../../platform/db/to-imp-claim';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { Imp } from '../write-imp/imp';
import { readImpSnapshot } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import type { FollowImpRows } from './types';

interface ImpNews {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

type Which = 'shown' | 'all';

interface Follower {
  readonly which: Which;
  readonly listener: (change: ImpNews) => void;
}

type Snapshot = Awaited<ReturnType<typeof readImpSnapshot>>;

export function createImpFollowers(db: ImpDatabase, activity: Activity) {
  // A listener may queue another turn. It must never inherit the writer's authority.
  const outside = AsyncLocalStorage.snapshot();

  const rowFollowers = new Set<FollowImpRows>();
  const followers = new Set<Follower>();

  const deliver = (current: readonly Follower[], before: Snapshot, after: Snapshot) => {
    for (const follower of current) {
      if (!followers.has(follower)) {
        continue;
      }

      const news = {
        before: visible(before, follower.which),
        after: visible(after, follower.which),
      };

      if (news.before === null && news.after === null) {
        continue;
      }

      try {
        const delivered = structuredClone(news);

        copyClaimKey(news.before?.claim, delivered.before?.claim);
        copyClaimKey(news.after?.claim, delivered.after?.claim);

        follower.listener(delivered);
      } catch (error) {
        getImpdLogger('events').warning('imp {id} follower failed: {error}', {
          id: after?.imp.id ?? before?.imp.id,
          error: getErrorMessage(error),
        });
      }
    }
  };

  // Membership is decided at commit. A subscriber can arrive after the transaction's first write.
  observeImpWrites(db, async (trx, id) => {
    const before = await readImpSnapshot(trx, id, activity);

    return async () => {
      const after = await readImpSnapshot(trx, id, activity);

      return () => {
        for (const follow of rowFollowers) {
          follow(before?.row ?? null, after?.row ?? null);
        }

        const current = [...followers];

        return () => {
          if (current.length > 0 && !isDeepStrictEqual(stored(before), stored(after))) {
            outside(deliver, current, before, after);
          }
        };
      };
    };
  });

  return {
    followImps: (which: Which, listener: Follower['listener']) => {
      const follower = { which, listener };

      followers.add(follower);

      return () => {
        followers.delete(follower);
      };
    },

    // for the core's own count of each VM, which every other follower finds up to date
    followRows: (follow: FollowImpRows): void => {
      rowFollowers.add(follow);
    },
  };
}

function visible(snapshot: Snapshot, which: Which) {
  return snapshot === null || (which === 'shown' && snapshot.hidden) ? null : snapshot.imp;
}

function stored(snapshot: Snapshot) {
  return snapshot === null
    ? null
    : {
        ...snapshot.imp,
        isBusy: undefined,
        uses: undefined,
        hidden: snapshot.hidden,
        claimKey: snapshot.claimKey,
      };
}
