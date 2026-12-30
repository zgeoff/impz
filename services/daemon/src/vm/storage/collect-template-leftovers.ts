import { TEMPLATE_PLACEHOLDER_NAME } from './constants';
import type { LiveStorage } from './storage-backend';

// The VM runtime reaps build work once it can prove the builder exited. A storage sweep can
// run before the VM census and must preserve the build's group and memory bound.
export function collectTemplateLeftovers(
  names: readonly string[],
  live: Pick<LiveStorage, 'templateKeys'>,
): string[] {
  return names.filter(
    (name) =>
      name !== TEMPLATE_PLACEHOLDER_NAME &&
      !name.startsWith('.build-') &&
      !live.templateKeys.has(name),
  );
}
