import type { ApiPart } from './types';

export function buildHealth(
  parts: readonly ApiPart[],
  ready: boolean,
  warnings: readonly string[],
) {
  return {
    status: 'ok',
    ready: ready && parts.every((part) => part.isReady?.() ?? true),
    warnings: [
      ...warnings,
      ...parts.flatMap((part) => part.listWarnings?.().map((warning) => warning.message) ?? []),
    ],
  };
}
