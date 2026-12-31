import type { CreateProgramBackend } from '../../vm/guest-channels/types';

export interface ProgramBindings {
  readonly createPrograms: CreateProgramBackend;
}
