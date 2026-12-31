import type { ApiPart } from './types';

interface HostWarnings {
  readonly rebootReason: string | null;
  readonly storage: readonly string[];
}

export function buildHealth(parts: readonly ApiPart[], ready: boolean, host: HostWarnings) {
  const listed = parts.flatMap((part) => part.listWarnings?.() ?? []);
  const isListed = listed.some((warning) => warning.code === 'HOST_NEEDS_REBOOT');

  const reboot =
    host.rebootReason === null || isListed ? [] : [`host needs a reboot: ${host.rebootReason}`];

  return {
    status: 'ok',
    ready: ready && parts.every((part) => part.isReady?.() ?? true),
    warnings: [...reboot, ...host.storage, ...listed.map((warning) => warning.message)],
  };
}
