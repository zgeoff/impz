import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpDatabase } from '../../platform/db/open-database';
import { probeBrokerSession, writeBrokerSession } from '../../platform/db/write-broker-session';
import type { ProgramDrivers } from '../../services/programs/types';
import { openAgentStream } from '../../vm/agent-client/open-agent-stream';
import { openCheckedAttach } from '../../vm/agent-client/open-checked-attach';
import { readAgentSessions } from '../../vm/agent-client/read-agent-sessions';

export function buildProgramDrivers(db: ImpDatabase): ProgramDrivers {
  const readColdBoots = (impID: string) => listColdBoots(db, impID);

  return {
    openStream: (guest, start, signal) => openAgentStream(guest, start, { signal, readColdBoots }),
    openCheckedAttach: (guest, attach, signal) =>
      openCheckedAttach(guest, attach, { signal, readColdBoots }),
    readSessions: readAgentSessions,
    preparedSessions: {
      probe: (impID, generation) => probeBrokerSession(db, impID, generation),
      write: (impID, session) => writeBrokerSession(db, impID, session),
    },
  };
}
