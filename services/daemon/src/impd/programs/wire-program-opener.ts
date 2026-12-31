import type { ImpDatabase } from '../../platform/db/open-database';
import { createProgramOpener } from '../../services/programs/create-program-opener';
import { buildProgramDrivers } from './build-program-drivers';
import type { ProgramParts } from './types';

export function wireProgramOpener(
  db: ImpDatabase,
  parts: ProgramParts,
  runtime: Parameters<typeof createProgramOpener>[0]['runtime'],
) {
  return createProgramOpener({
    ...buildProgramDrivers(db),
    preparedSessions: parts.preparedSessions,
    buildSetUpError: parts.programs.buildSetUpError,
    runtime,
    open: parts.programs.openProgram,
  });
}
