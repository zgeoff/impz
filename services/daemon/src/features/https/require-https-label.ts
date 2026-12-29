import { formatImpRef } from '@impz/api';
import { findHttpsLabel } from '../../platform/http/proxy/https-config';
import type { HttpsConfig } from '../../platform/http/proxy/https-config';

interface LabelHolder {
  readonly name: string;
  readonly project: string | null;
  readonly moveState: string | null;
}

interface Readers {
  readonly readImps: (label: string) => Promise<readonly LabelHolder[]>;
  readonly readService: (
    label: string,
  ) => Promise<{ readonly imp: LabelHolder; readonly name: string } | undefined>;
}

export async function requireHttpsLabel(
  config: Pick<HttpsConfig, 'domain' | 'apiHost'>,
  readers: Readers,
): Promise<void> {
  const label = findHttpsLabel(config);

  if (label === null) {
    return;
  }

  const service = await readers.readService(label);

  if (service !== undefined && service.imp.moveState !== 'receiving') {
    throw new Error(
      `IMP_API_HOST ${config.apiHost} is the hostname of service ${service.name} of imp ${formatImpRef(service.imp)}; remove that service, or choose another host`,
    );
  }

  const holders = await readers.readImps(label);

  const holder = holders.find((imp) => imp.moveState !== 'receiving');

  if (holder !== undefined) {
    throw new Error(
      `IMP_API_HOST ${config.apiHost} is the hostname of the imp ${formatImpRef(holder)}; destroy that imp, or choose another host`,
    );
  }
}
