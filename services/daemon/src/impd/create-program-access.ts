import type { Caller } from '../api/types';
import { withRefusal } from '../core/fits/with-refusal';
import type { Refused } from '../core/tables/refused';
import { toCallerError } from '../services/access/to-caller-error';
import type { OpenProgram } from '../services/programs/types';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import { makeOpenProgram } from './programs/make-open-program';
import type { ProgramParts } from './programs/types';
import { wireProgramOpener } from './programs/wire-program-opener';
import { withProgramOverrides } from './programs/with-program-overrides';
import { toAgentRefusal } from './to-agent-refusal';
import type { CommandDrivers } from './types';

interface ProgramAccessCore extends ClientCore, Pick<CommandDrivers, 'programRuntime' | 'agent'> {}

interface ProgramAccessParts extends ClientParts, ProgramParts {}

export type ProgramAccess = ReturnType<typeof createProgramAccess>;

// What commands and SSH share to open something in a guest for a caller, whose refusal says only
// what this caller may read.
export function createProgramAccess(core: ProgramAccessCore, parts: ProgramAccessParts) {
  const openGuestProgram = withProgramOverrides(
    wireProgramOpener(core.db, parts, core.programRuntime),
    core.agent,
  );

  const showError = (caller: Caller, error: unknown) =>
    toCallerError(error, { principal: caller.principal, nowMs: parts.now() });

  const settleOpen = <T>(caller: Caller, work: () => Promise<T>): Promise<T | Refused> =>
    withRefusal(work, (failure) => showError(caller, toAgentRefusal(failure)));

  return {
    ...createClientAccess(core, parts),
    settleOpen,
    openGuestProgram,
    openProgram: (caller: Caller, ...opening: Parameters<OpenProgram>) =>
      makeOpenProgram(openGuestProgram, (work) => settleOpen(caller, work))(...opening),
  };
}
