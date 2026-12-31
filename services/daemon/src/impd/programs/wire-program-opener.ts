import type { ImpDatabase } from '../../platform/db/open-database';
import { createProgramOpener } from '../../services/programs/create-program-opener';
import { buildProgramDrivers } from './build-program-drivers';
import type { Programs } from './types';

export function wireProgramOpener(
  db: ImpDatabase,
  programs: Pick<Programs, 'openProgram'>,
  runtime: Parameters<typeof createProgramOpener>[0]['runtime'],
) {
  const drivers = buildProgramDrivers(db);

  return createProgramOpener({ ...drivers, runtime, open: programs.openProgram });
}
