import type { WakeParams } from '../../../vm/runtime/wake-params';

// A wake that an older impd queued names no memory file, so its recovery fails it and undoes it.
export function requireWakeMemory(params: WakeParams): NonNullable<WakeParams['memory']> {
  if (params.memory === null) {
    throw new Error('a wake that an earlier impd queued cannot load its memory');
  }

  return params.memory;
}
