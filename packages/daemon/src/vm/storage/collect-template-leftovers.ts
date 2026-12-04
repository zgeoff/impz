import { TEMPLATE_PLACEHOLDER_NAME } from './constants';
import type { LiveStorage } from './storage-backend';

// The entries of the templates folder that no row names: a folder that an older impd built and
// that nothing imported. A work folder of a build starts with a dot, and the shared placeholder
// drive is no template.
export function collectTemplateLeftovers(
  names: readonly string[],
  live: Pick<LiveStorage, 'templateKeys'>,
): string[] {
  return names.filter(
    (name) =>
      !name.startsWith('.') && name !== TEMPLATE_PLACEHOLDER_NAME && !live.templateKeys.has(name),
  );
}
