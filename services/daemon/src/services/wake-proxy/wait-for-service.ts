import { formatImpRef } from '@impz/api';
import type { BuildErrorPage, GuestAddress, ResolvedProxyImp } from './types';

interface ServiceWait {
  readonly imp: GuestAddress;
  readonly service: string;
  readonly port: number;
  readonly signal: AbortSignal;
  readonly readRoute: () => ResolvedProxyImp | undefined | Promise<ResolvedProxyImp | undefined>;
  readonly waitForPort: (host: string, port: number, signal: AbortSignal) => Promise<boolean>;
  readonly buildErrorPage: BuildErrorPage;
}

export async function waitForService(wait: Readonly<ServiceWait>): Promise<Response | null> {
  const imp = wait.imp;
  const service = wait.service;
  const port = wait.port;

  const isListening = await wait.waitForPort(imp.ip, port, wait.signal);

  if (!isListening) {
    const name = formatImpRef(imp);

    const page = wait.buildErrorPage(
      503,
      `Service ${service} of imp ${name} is not listening on port ${String(port)}. It may still be starting. If this goes on, read its log with impz services logs ${name} ${service}.`,
      'The service is not ready',
    );

    page.headers.set('retry-after', '5');

    return page;
  }

  if (wait.signal.aborted) {
    return null;
  }

  const current = await wait.readRoute();

  if (
    current?.imp.id === imp.id &&
    current.service?.name === service &&
    current.service.port === port
  ) {
    return null;
  }

  const page = wait.buildErrorPage(
    503,
    `The address of service ${service} of imp ${formatImpRef(imp)} changed while this request waited. Send the request again.`,
    'The service changed',
  );

  page.headers.set('retry-after', '0');

  return page;
}
