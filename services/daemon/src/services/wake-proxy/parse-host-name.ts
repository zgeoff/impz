import { isHostLabel } from '../../platform/http/proxy/is-host-label';
import { normalizeHost } from '../../platform/http/proxy/normalize-host';

// The host label of the request's first label; the imp it names is found by equality, never by
// splitting the label.
export function parseHostName(host: string | null): string | null {
  const hostname = normalizeHost(host);

  if (hostname === null) {
    return null;
  }

  const labels = hostname.split('.');

  if (labels.length < 2 || /^[\d.]+$/u.test(hostname)) {
    return null;
  }

  const label = labels[0] ?? '';

  return isHostLabel(label) ? label : null;
}
