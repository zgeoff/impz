import { formatImpRef } from '@impz/api';
import type { ImpRoute } from '../../platform/http/proxy/types';
import { buildRoutePage } from './build-route-page';
import { findServicePort } from './find-service-port';
import type { OpenedGuest, ProxyImps } from './types';

interface ServiceWait {
  readonly route: ImpRoute;
  readonly imp: OpenedGuest['imp'];
  readonly service: string;
  readonly port: number;
  readonly signal: AbortSignal;
  readonly readImp: ProxyImps['readImp'];
  readonly waitForPort: (host: string, port: number, signal: AbortSignal) => Promise<boolean>;
}

export async function waitForService(wait: Readonly<ServiceWait>): Promise<Response | null> {
  const imp = wait.imp;
  const service = wait.service;
  const port = wait.port;

  const isListening = await wait.waitForPort(imp.ip, port, wait.signal);

  if (wait.signal.aborted) {
    return null;
  }

  const name = formatImpRef(imp);

  if (!isListening) {
    return buildRoutePage(
      wait.route,
      503,
      `Service ${service} of imp ${name} is not listening on port ${String(port)}. It may still be starting. If this goes on, read its log with impz services logs ${name} ${service}.`,
      { title: 'The service is not ready', retryAfterS: 5 },
    );
  }

  // the address may have gone to another program during the wait
  const current = await wait.readImp(imp.id);

  return current !== null &&
    findServicePort(current, service) === port &&
    wait.route.isStill(current)
    ? null
    : buildRoutePage(
        wait.route,
        503,
        `The address of service ${service} of imp ${name} changed while this request waited. Send the request again.`,
        { title: 'The service changed', retryAfterS: 0 },
      );
}
