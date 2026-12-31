import { buildErrorPage } from '../../platform/http/proxy/build-error-page';
import type { ImpRoute } from '../../platform/http/proxy/types';

// a stranger on the internet learns no more than the status
const PUBLIC_DETAILS = {
  404: 'No public imp here.',
  502: 'This site did not answer.',
  503: 'This site is not available right now.',
} as const;

interface PageOptions {
  readonly title?: string;
  readonly retryAfterS?: number;
}

export function buildRoutePage(
  route: Pick<ImpRoute, 'visitor'>,
  status: keyof typeof PUBLIC_DETAILS,
  detail: string,
  options: PageOptions = {},
): Response {
  const page =
    route.visitor === 'public'
      ? buildErrorPage(status, PUBLIC_DETAILS[status])
      : buildErrorPage(status, detail, options.title);

  if (options.retryAfterS !== undefined) {
    page.headers.set('retry-after', String(options.retryAfterS));
  }

  return page;
}

export function buildNotFoundPage(route: Pick<ImpRoute, 'label' | 'visitor'>): Response {
  return buildRoutePage(route, 404, `There is no imp named ${route.label}.`);
}
