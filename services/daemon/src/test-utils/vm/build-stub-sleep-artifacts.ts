import type { MemorySavesDeps } from '../../core/life/sleep/types';

export function buildStubSleepArtifacts(): MemorySavesDeps['artifacts'] {
  return { commitStaged: () => Promise.reject(new Error('this runtime commits no sleep')) };
}
