import type { createPrograms } from '../../services/programs/create-programs';
import type { PreparedSessions } from '../../services/programs/types';

export type Programs = ReturnType<typeof createPrograms>;

export interface ProgramParts {
  readonly programs: Programs;
  readonly preparedSessions: PreparedSessions;
}
