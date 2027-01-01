import { toExactOptional } from '@zgeoff/std';
import type { Caller } from '../api/types';
import { toRefused } from '../core/fits/to-refused';
import { withRefusal } from '../core/fits/with-refusal';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpRecord } from '../platform/db/list-imps';
import { toCallerError } from '../services/access/to-caller-error';
import { createProgramOpener } from '../services/programs/create-program-opener';
import type { OpenProgram, ProgramGuests } from '../services/programs/types';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import { makeGuestOpener } from './make-guest-opener';
import { buildProgramDrivers } from './programs/build-program-drivers';
import type { ProgramParts } from './programs/types';
import { withProgramOverrides } from './programs/with-program-overrides';
import { toAgentRefusal } from './to-agent-refusal';
import type { CommandDrivers } from './types';

interface ProgramAccessCore extends ClientCore, Pick<CommandDrivers, 'programRuntime' | 'agent'> {}

interface ProgramAccessParts extends ClientParts, ProgramParts {}

export type ProgramAccess = ReturnType<typeof createProgramAccess>;

// What commands and SSH share to open something in a guest for a caller, whose refusal says only
// what this caller may read. impd's own work has no caller.
export function createProgramAccess(core: ProgramAccessCore, parts: ProgramAccessParts) {
  const runtime = core.programRuntime;
  const drivers = buildProgramDrivers(core.db, runtime.findPaths);

  const openGuest = makeGuestOpener({
    openGuest: runtime.openGuest,
    now: parts.now,
    toRefusal: (error) => toRefused(toAgentRefusal(error)),
  });

  const showError = (caller: Caller | null, error: unknown) => {
    const viewer = caller === null ? null : { principal: caller.principal, nowMs: parts.now() };

    return toCallerError(toAgentRefusal(error), viewer);
  };

  const buildGuests = (caller: Caller | null): ProgramGuests => ({
    openGuest: (ask, how) => openGuest(caller, ask, how),
    withImp: (ask, work) => {
      const target: CheckedTarget = {
        kind: 'resolved',
        imp: { id: ask.id, name: ask.id, project: null },
        ...(ask.by !== 'impd' && { by: ask.by }),
      };

      const workOn = (imp: Pick<ImpRecord, 'state' | 'vmId'>) => {
        const vmID = imp.state === 'running' ? imp.vmId : null;

        return work(vmID);
      };

      return withRefusal(
        () => runtime.withImp(target, workOn, toExactOptional({ signal: ask.signal })),
        (failure) => showError(caller, failure),
      );
    },
  });

  const openProgram = (caller: Caller | null, ...opening: Parameters<OpenProgram>) => {
    const open = createProgramOpener({
      ...drivers,
      guests: buildGuests(caller),
      preparedSessions: parts.preparedSessions,
      buildSetUpRefusal: parts.programs.buildSetUpRefusal,
      open: parts.programs.openProgram,
    });

    return withProgramOverrides(open, core.agent)(...opening);
  };

  return { ...createClientAccess(core, parts), openProgram };
}
