import { match } from 'ts-pattern';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ProgramDrivers } from '../../services/programs/types';
import { openAgentStream } from '../../vm/agent-client/open-agent-stream';
import { openCheckedAttach } from '../../vm/agent-client/open-checked-attach';
import { readAgentSessions } from '../../vm/agent-client/read-agent-sessions';
import type { AgentStreamStart } from '../../vm/agent-client/types';
import { withColdBoots } from './with-cold-boots';

export function buildProgramDrivers(db: ImpDatabase): ProgramDrivers {
  return {
    openStream: (guest, start, signal) => {
      const opening = openAgentStream(guest, start, signal);

      return isSession(start) ? withColdBoots(opening, () => listColdBoots(db, guest.id)) : opening;
    },
    openCheckedAttach: async (guest, attach, signal) => {
      // The guest replaces its viewer before STARTED, so all database reads finish first.
      const coldBoots = await listColdBoots(db, guest.id);

      return withColdBoots(openCheckedAttach(guest, attach, signal), () =>
        Promise.resolve(coldBoots),
      );
    },
    readSessions: readAgentSessions,
  };
}

function isSession(start: AgentStreamStart): boolean {
  return match(start)
    .with({ kind: 'attach' }, () => true)
    .with(
      { kind: 'exec' },
      (exec) => exec.request.session !== undefined && exec.request.outer !== true,
    )
    .exhaustive();
}
