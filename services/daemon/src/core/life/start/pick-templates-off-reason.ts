import { TEMPLATES_OFF_REASON } from './templates-off-reason';
import type { StartDependencies } from './types';

// why a cold boot took the kernel when the host asks for boot templates and has no namespaces, or
// null when that is not why
export function pickTemplatesOffReason(
  config: Pick<StartDependencies['config'], 'bootTemplates' | 'guestNetns'>,
): string | null {
  return config.bootTemplates && config.guestNetns === null ? TEMPLATES_OFF_REASON : null;
}
