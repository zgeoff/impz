import { match } from 'ts-pattern';
import type { TemplateFault } from '../../../vm/runtime';

// Whose fault a failed template restore is, from the step that failed: the template's own for a
// load, a resume or a parked agent that never answers (the template store tells a busy host
// apart), and the imp's for the claim or anything before the steps.
export function pickTemplateFault(failedStep: string | null): TemplateFault {
  return match(failedStep)
    .with('launch', 'loadMemory', 'resume', () => 'load' as const)
    .with('waitForGuest', () => 'agent' as const)
    .otherwise(() => null);
}
