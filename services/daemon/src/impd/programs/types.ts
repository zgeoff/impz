import type { ImpRecord } from '../../platform/db/list-imps';
import type { createPrograms } from '../../services/programs/create-programs';
import type { PreparedSessions } from '../../services/programs/types';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';

export type Programs = ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>;

export interface ProgramParts {
  readonly programs: Programs;
  readonly preparedSessions: PreparedSessions;
}
