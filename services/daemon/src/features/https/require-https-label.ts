import { formatHostLabel, formatImpRef, formatServiceLabel } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';

export interface ReservedHost {
  readonly apiHost: string;

  // null when the API is on the domain itself
  readonly label: string | null;
}

type ListImps = (which: 'shown') => Promise<readonly Imp[]>;

export async function requireHttpsLabel(host: ReservedHost, listImps: ListImps): Promise<void> {
  if (host.label === null) {
    return;
  }

  const imps = await listImps('shown');

  for (const imp of imps) {
    const service = Object.keys(imp.servicePorts).find(
      (name) => formatServiceLabel(imp, name) === host.label,
    );

    if (service !== undefined) {
      throw new Error(
        `IMP_API_HOST ${host.apiHost} is the hostname of service ${service} of imp ${formatImpRef(imp)}; remove that service, or choose another host`,
      );
    }

    if (formatHostLabel(imp) === host.label) {
      throw new Error(
        `IMP_API_HOST ${host.apiHost} is the hostname of the imp ${formatImpRef(imp)}; destroy that imp, or choose another host`,
      );
    }
  }
}
