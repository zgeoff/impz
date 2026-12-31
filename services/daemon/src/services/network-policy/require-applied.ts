import type { EnforcementResult } from './egress-enforcement';

// Throws why the firewall may not be as the caller asked.
export function requireApplied(result: EnforcementResult): void {
  if (result.kind === 'refused') {
    throw new Error(result.reason);
  }

  if (result.kind === 'unknown') {
    throw new Error('the firewall gave no answer, so the change may be in force or not');
  }
}
