import { HOST_LABEL_MAX, formatHostLabel, formatImpRef, formatServiceLabel } from '@impz/api';
import type { ServicePorts } from './service-ports-schema';

// The part of an imp that decides its addresses: the imp's own, and one per service with a port.
export interface AddressedImp {
  readonly id?: string;
  readonly project: string | null;
  readonly name: string;
  readonly servicePorts: ServicePorts;
}

export type AddressRefusal<Holder extends AddressedImp = AddressedImp> =
  | { readonly kind: 'long'; readonly label: string; readonly service: string }
  | {
      readonly kind: 'taken';
      readonly label: string;

      // the service whose address it is on each side; null for the imp's own address
      readonly service: string | null;
      readonly holder: Holder;
      readonly holderService: string | null;
    };

// Why an imp may not hold its addresses beside the imps present, or null when it may. An address
// is refused when it is too long for DNS, or when another imp or its service is served there. An
// imp's own label always fits, because its name and project are short enough.
export function findAddressRefusal<Holder extends AddressedImp>(
  claim: Readonly<AddressedImp>,
  present: readonly Holder[],
): AddressRefusal<Holder> | null {
  const claimed = collectAddresses(claim);

  for (const address of claimed) {
    if (address.service !== null && address.label.length > HOST_LABEL_MAX) {
      return { kind: 'long', label: address.label, service: address.service };
    }
  }

  const others = present.filter((imp) => claim.id === undefined || imp.id !== claim.id);

  for (const holder of others) {
    for (const held of collectAddresses(holder)) {
      const clash = claimed.find((address) => address.label === held.label);

      if (clash !== undefined) {
        return {
          kind: 'taken',
          label: held.label,
          service: clash.service,
          holder,
          holderService: held.service,
        };
      }
    }
  }

  return null;
}

export function formatAddressRefusal(
  claim: Readonly<AddressedImp>,
  refusal: Readonly<AddressRefusal>,
): string {
  const claimant = formatOwner(claim, refusal.service);

  if (refusal.kind === 'taken') {
    const fix = refusal.service === null ? 'imp name' : 'service or imp name';

    return `${claimant} would share the address ${refusal.label} with ${formatOwner(refusal.holder, refusal.holderService)}; choose another ${fix}`;
  }

  const room = HOST_LABEL_MAX - formatServiceLabel(claim, '').length;

  const fix =
    room > 0
      ? `give the service a name of ${String(room)} characters or fewer, or the imp a shorter name`
      : 'give the imp a shorter name';

  return `${claimant} would be served at ${refusal.label}, which has ${String(refusal.label.length)} characters where an address allows ${String(HOST_LABEL_MAX)}; ${fix}`;
}

function formatOwner(imp: Readonly<AddressedImp>, service: string | null): string {
  const ref = `imp ${formatImpRef(imp)}`;

  return service === null ? ref : `service ${service} of ${ref}`;
}

function collectAddresses(
  imp: Readonly<AddressedImp>,
): { readonly label: string; readonly service: string | null }[] {
  return [
    { label: formatHostLabel(imp), service: null },
    ...Object.keys(imp.servicePorts).map((service) => ({
      label: formatServiceLabel(imp, service),
      service,
    })),
  ];
}
