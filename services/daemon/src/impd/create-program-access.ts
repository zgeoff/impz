import { toExactOptional } from '@zgeoff/std';
import type { Caller } from '../api/types';
import { toRefused } from '../core/fits/to-refused';
import { withRefusal } from '../core/fits/with-refusal';
import type { Imp } from '../core/write-imp/imp';
import { createProgramOpener } from '../services/programs/create-program-opener';
import type { OpenProgram, ProgramGuests } from '../services/programs/types';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import { makeGuestOpener } from './make-guest-opener';
import { buildProgramDrivers } from './programs/build-program-drivers';
import type { ProgramParts } from './programs/types';
import { withProgramOverrides } from './programs/with-program-overrides';
import { showCallerRefusal } from './show-caller-refusal';
import { toAgentRefusal } from './to-agent-refusal';
import type { CommandDrivers } from './types';

interface ProgramAccessCore extends ClientCore, Pick<CommandDrivers, 'programRuntime' | 'agent'> {}

interface ProgramAccessParts extends ClientParts, ProgramParts {}

export type ProgramAccess = ReturnType<typeof createProgramAccess>;

// What commands and SSH share to open something in a guest for a caller, whose refusal says only
// what this caller may read.
export function createProgramAccess(core: ProgramAccessCore, parts: ProgramAccessParts) {
  const runtime = core.programRuntime;
  const drivers = buildProgramDrivers(core.db, runtime.findPaths);

  const openGuest = makeGuestOpener({
    openGuest: runtime.openGuest,
    now: parts.now,
    toRefusal: (error) => toRefused(toAgentRefusal(error)),
  });

  const guests: ProgramGuests = {
    openGuest: (ask, how) => openGuest(null, ask, how),
    withImp: (ask, work) => {
      const workOn = (imp: Pick<Imp, 'state' | 'vmID'>) => {
        const vmID = imp.state === 'running' ? imp.vmID : null;

        return work(vmID);
      };

      return withRefusal(
        () =>
          runtime.withImp(
            { id: ask.id, by: ask.by, reference: ask.id },
            workOn,
            toExactOptional({ signal: ask.signal }),
          ),
        toAgentRefusal,
      );
    },
  };

  const open = withProgramOverrides(
    createProgramOpener({
      ...drivers,
      guests,
      preparedSessions: parts.preparedSessions,
      buildSetUpRefusal: parts.programs.buildSetUpRefusal,
      open: parts.programs.openProgram,
    }),
    core.agent,
  );

  const openProgram = async (caller: Caller | null, ...opening: Parameters<OpenProgram>) => {
    const opened = await open(...opening);

    return showCallerRefusal(opened, caller, parts.now());
  };

  return { ...createClientAccess(core, parts), openProgram };
}
