import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { StartTimer } from '../../platform/process/start-timer';
import { buildServiceErrorPage } from './build-service-error-page';
import type { RoutedImp } from './read-routed-imp';
import { waitForPort } from './wait-for-port';

const START_TIMEOUT_MS = 30_000;

interface ServiceWait {
  readonly imp: ImpRecord;
  readonly service: RoutedImp['service'];
  readonly timeoutMs: number | undefined;
  readonly startTimer: StartTimer;
  readonly signal: AbortSignal;
}

// Waits for a service to listen, because it may still be starting, as after a cold boot. Returns
// the page to answer with when it does not in time, and null when the request can go on.
export async function waitForService(wait: Readonly<ServiceWait>): Promise<Response | null> {
  if (wait.service === null) {
    return null;
  }

  const isListening = await waitForPort({
    host: wait.imp.ip,
    port: wait.service.port,
    timeoutMs: wait.timeoutMs ?? START_TIMEOUT_MS,
    startTimer: wait.startTimer,
    signal: wait.signal,
  });

  return isListening ? null : buildServiceErrorPage(wait.service, formatImpRef(wait.imp));
}
