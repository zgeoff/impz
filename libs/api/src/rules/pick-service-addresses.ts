import type { ImpAddress } from '../schemas/imp-address-schema';

interface ServiceAddress extends ImpAddress {
  readonly service: string;
}

// The one address of each service to show a person: the HTTPS one, when the service has it.
export function pickServiceAddresses(addresses: readonly ImpAddress[]): ServiceAddress[] {
  const picked = new Map<string, ServiceAddress>();

  for (const address of addresses) {
    const service = address.service;

    if (service !== null && (address.kind === 'https' || !picked.has(service))) {
      picked.set(service, { ...address, service });
    }
  }

  return [...picked.values()];
}
