import type { DiskBudget } from '../../vm/storage/disk-budget';

export interface RoomHolds {
  // keeps room for an imp's disk from now until `release`, replacing any room held for the key
  readonly reserve: (key: string, bytes: number) => Promise<void>;

  // true while room is held for the key
  readonly isHeld: (key: string) => boolean;

  // lets go of the room held for the key, if any
  readonly release: (key: string) => void;
}

interface Held {
  readonly end: () => void;
}

// Room that stays reserved between two steps of one operation, so a writer that takes the free
// space between them cannot make the later step refuse. The room is in memory only: a restart
// loses it, and the later step then reserves afresh.
export function createRoomHolds(diskBudget: Pick<DiskBudget, 'withRoom'>): RoomHolds {
  const held = new Map<string, Held>();

  const release = (key: string): void => {
    held.get(key)?.end();
    held.delete(key);
  };

  return {
    reserve: async (key, bytes) => {
      release(key);

      const taken = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();

      const holding = diskBudget.withRoom(bytes, async () => {
        held.set(key, {
          end: () => {
            ended.resolve();
          },
        });

        taken.resolve();

        await ended.promise;
      });

      await Promise.race([taken.promise, holding]);
    },
    isHeld: (key) => held.has(key),
    release,
  };
}
