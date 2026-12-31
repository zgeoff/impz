import type { GenerationLog } from '../../../features/sessions/types';
import {
  createGenerationLog,
  loadGenerationLog,
  readGenerationMeta,
} from '../create-generation-log';

// opens the log as impd does: a new one, or the one that is there, cut back to its count
export function openTestLog(directory: string): Promise<GenerationLog> {
  const options = {
    directory,
    segmentBytes: 8,
    maxBytes: 24,
    withRoom: <T>(_bytes: number, write: () => Promise<T>) => write(),
    startTimer: () => () => {},
    now: () => 1000,
  };

  const meta = readGenerationMeta(directory);

  if (meta !== null) {
    return loadGenerationLog(options, meta);
  }

  return createGenerationLog(options, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });
}
