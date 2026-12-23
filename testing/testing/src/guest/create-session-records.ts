import type { MessageInitShape } from '@bufbuild/protobuf';
import type { PreviousSchema } from '@impz/agent-protocol';
import type { GuestExit } from './start-guest-process';
import type { Session } from './types';

type PreviousInit = MessageInitShape<typeof PreviousSchema>;

export interface SessionRecords {
  readonly read: (name: string) => PreviousInit | undefined;

  // keeps how the session ended, unless a newer session of its name has ended already
  readonly write: (session: Session, exit: GuestExit) => void;
  readonly clear: () => void;
}

// How the last session of each name ended, for the newest names up to the limit.
export function createSessionRecords(limit: number): SessionRecords {
  const records = new Map<string, { readonly seq: number; readonly previous: PreviousInit }>();

  return {
    read: (name) => records.get(name)?.previous,
    write: (session, exit) => {
      if ((records.get(session.name)?.seq ?? 0) > session.seq) {
        return;
      }

      records.set(session.name, {
        seq: session.seq,
        previous: { executionGeneration: session.generation, end: session.ring.end(), exit },
      });

      const [oldest] = [...records].toSorted(([, left], [, right]) => left.seq - right.seq);

      if (records.size > limit && oldest !== undefined) {
        records.delete(oldest[0]);
      }
    },
    clear: () => {
      records.clear();
    },
  };
}
