import { NameSchema } from '@impz/api';
import { normalizeHost } from '../proxy/normalize-host';

export type DomainRoute =
  | { readonly kind: 'api' }
  | { readonly kind: 'imp'; readonly name: string };

export interface DomainNames {
  readonly domain: string;
  readonly apiHost: string;
}

export function parseDomainHost(host: string | null, names: DomainNames): DomainRoute | null {
  const hostname = normalizeHost(host);

  if (hostname === null) {
    return null;
  }

  if (hostname === names.apiHost) {
    return { kind: 'api' };
  }

  if (hostname === names.domain) {
    return null;
  }

  if (!hostname.endsWith(`.${names.domain}`)) {
    return null;
  }

  const label = hostname.slice(0, -(names.domain.length + 1));
  const parsed = NameSchema.safeParse(label);

  return parsed.success && !label.includes('.') ? { kind: 'imp', name: parsed.data } : null;
}
