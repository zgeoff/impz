import { buildErrorPage } from './build-error-page';

export function buildServiceMovedPage(service: Readonly<{ name: string }>, imp: string): Response {
  const page = buildErrorPage(
    503,
    `The address of service ${service.name} of imp ${imp} changed while this request waited. Send the request again.`,
    'The service changed',
  );

  page.headers.set('retry-after', '0');

  return page;
}
