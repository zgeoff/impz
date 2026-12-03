import { formatUnusableMemory } from '../backends/firecracker/format-unusable-memory';
import type { Fallback } from '../imps-contract/types';

// A wake that asked to fail on a memory the host cannot use, in place of booting fresh.
export class UnusableMemoryError extends Error {
  readonly fallback: Fallback;

  constructor(fallback: Readonly<Fallback>) {
    super(formatUnusableMemory(fallback.reason));

    this.name = 'UnusableMemoryError';
    this.fallback = fallback;
  }

  get unusable(): Fallback['reason'] {
    return this.fallback.reason;
  }
}
