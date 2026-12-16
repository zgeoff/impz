import { TEMPLATE_PLACEHOLDER_NAME } from './constants';
import type { LiveStorage } from './storage-backend';

// The entries of the templates folder that no row names: a folder that nothing imported, and the
// dot-named work folder of a build or removal that a restart cut. A build runs in the storage gate,
// so a sweep that holds it alone finds no live work folder. The placeholder drive is no template.
export function collectTemplateLeftovers(
  names: readonly string[],
  live: Pick<LiveStorage, 'templateKeys'>,
): string[] {
  return names.filter((name) => name !== TEMPLATE_PLACEHOLDER_NAME && !live.templateKeys.has(name));
}
