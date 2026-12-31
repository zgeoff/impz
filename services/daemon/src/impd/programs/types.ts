import type { ReadBrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import type { CreateProgramBackend } from '../../vm/guest-channels/types';

export interface ProgramBindings {
  readonly createPrograms: CreateProgramBackend;
  readonly readExecEnv: ReadBrokerExecEnv;
}
