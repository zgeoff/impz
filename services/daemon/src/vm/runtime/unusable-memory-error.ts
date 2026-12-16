import { formatUnusableMemory } from '../backends/firecracker/format-unusable-memory';
import type { Fallback } from '../imps-contract/types';

// A wake that asked to fail on a memory the host cannot use, in place of booting fresh.
export class UnusableMemoryError extends Error {
  readonly fallback: Fallback;

  // the step of a boot template's restore that failed; null for any other wake, or a restore that
  // failed before its operation had a step to fail
  readonly failedStep: string | null;

  constructor(fallback: Readonly<Fallback>, failedStep: string | null = null) {
    super(formatUnusableMemory(fallback.reason));

    this.name = 'UnusableMemoryError';
    this.fallback = fallback;
    this.failedStep = failedStep;
  }

  get unusable(): Fallback['reason'] {
    return this.fallback.reason;
  }
}
