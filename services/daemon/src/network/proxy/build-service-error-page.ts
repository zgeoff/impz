import { buildErrorPage } from './build-error-page';

const RETRY_AFTER_S = 5;

export function buildServiceErrorPage(
  service: Readonly<{ name: string; port: number }>,
  imp: string,
): Response {
  const page = buildErrorPage(
    503,
    `Service ${service.name} of imp ${imp} is not listening on port ${String(service.port)}. It may still be starting. If this goes on, read its log with impz services logs ${imp} ${service.name}.`,
    'The service is not ready',
  );

  page.headers.set('retry-after', String(RETRY_AFTER_S));

  return page;
}
