import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { createProgramOpener } from '../../services/programs/create-program-opener';
import type { createPrograms } from '../../services/programs/create-programs';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { buildProgramDrivers } from './build-program-drivers';

type Programs = ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>;

export function wireProgramOpener(
  db: ImpDatabase,
  programs: Pick<Programs, 'openProgram'>,
  runtime: Parameters<typeof createProgramOpener>[0]['runtime'],
) {
  const drivers = buildProgramDrivers(db);

  return createProgramOpener({ ...drivers, runtime, open: programs.openProgram });
}
