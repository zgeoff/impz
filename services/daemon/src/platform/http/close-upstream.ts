import type { StartTimer } from '../process/start-timer';
import { toSendableCloseCode } from './to-sendable-close-code';
import type { UpstreamSocket } from './types';

const DRAIN_TIMEOUT_MS = 60_000;

// Closes an upstream after its client left. The upstream first gets the messages still queued for it.
// One that reads none would keep them in memory for ever, so it is terminated after a minute.
export function closeUpstream(
  upstream: Pick<UpstreamSocket, 'readyState' | 'close' | 'terminate' | 'addEventListener'>,
  code: number,
  reason: string,
  startTimer: StartTimer,
): void {
  if (upstream.readyState > WebSocket.OPEN) {
    return;
  }

  const cancelTimer = startTimer(() => {
    upstream.terminate();
  }, DRAIN_TIMEOUT_MS);

  upstream.addEventListener('close', cancelTimer);
  upstream.close(toSendableCloseCode(code), reason);
}
