import { match } from 'ts-pattern';
import { SYSTEM_AGENT_PATH } from '../../core/drivers/vm/system-agent-path';
import { toRefused } from '../../core/fits/to-refused';
import { withRefusal } from '../../core/fits/with-refusal';
import { listColdBoots } from '../../core/state/list-cold-boots';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ProgramDrivers } from '../../services/programs/types';
import { openAgentStream } from '../../vm/agent-client/open-agent-stream';
import { openCheckedAttach } from '../../vm/agent-client/open-checked-attach';
import { readAgentSessions } from '../../vm/agent-client/read-agent-sessions';
import type { AgentStreamStart } from '../../vm/agent-client/types';
import { requireFeature } from '../../vm/sleep/require-feature';
import { toAgentRefusal } from '../to-agent-refusal';
import type { GuestRuntime } from '../types';
import { withColdBoots } from './with-cold-boots';

export function buildProgramDrivers(
  db: ImpDatabase,
  findPaths: GuestRuntime['findPaths'],
): ProgramDrivers {
  return {
    systemAgentPath: SYSTEM_AGENT_PATH,
    openStream: (guest, start, signal) =>
      withRefusal(() => {
        const opening = openAgentStream(guest, start, signal);

        return isSession(start)
          ? withColdBoots(opening, () => listColdBoots(db, guest.id))
          : opening;
      }, toAgentRefusal),
    openCheckedAttach: (guest, attach, signal) =>
      withRefusal(async () => {
        // The guest replaces its viewer before STARTED, so all database reads finish first.
        const coldBoots = await listColdBoots(db, guest.id);

        return withColdBoots(openCheckedAttach(guest, attach, signal), () =>
          Promise.resolve(coldBoots),
        );
      }, toAgentRefusal),
    readSessions: (guest, read) =>
      withRefusal(() => readAgentSessions(guest, read), toAgentRefusal),
    checkFeature: (id, feature) => {
      try {
        requireFeature(findPaths(id), feature);

        return null;
      } catch (error) {
        return toRefused(toAgentRefusal(error));
      }
    },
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
