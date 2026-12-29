import type { ApiPart } from './types';

export function collectImpFieldPresenters(parts: readonly ApiPart[]) {
  return parts.flatMap((part) => {
    const present = part.impFields?.present;

    return typeof present === 'function' ? [{ name: part.name, present }] : [];
  });
}
