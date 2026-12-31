import type { SeenImp } from './types';

interface GuestSigns {
  readonly atMs: number;

  // The proxy sends `Connection: close` upstream, so a finished proxied
  // request leaves no keep-alive socket in the guest to count.
  readonly tcpConnections: number;
  readonly cpuPercent: number | null;
}

// "hold", "tcp", "cpu", or the word under which an open use is counted
export function findAwakeWord(
  imp: Pick<SeenImp, 'awakeUntilMs' | 'uses'>,
  signs: GuestSigns,
  busyCpuPercent: number,
): string | null {
  if (imp.awakeUntilMs !== null && imp.awakeUntilMs > signs.atMs) {
    return 'hold';
  }

  const use = Object.entries(imp.uses).find(([, count]) => count > 0);

  if (use !== undefined) {
    return use[0];
  }

  if (signs.tcpConnections > 0) {
    return 'tcp';
  }

  return signs.cpuPercent !== null && signs.cpuPercent > busyCpuPercent ? 'cpu' : null;
}
