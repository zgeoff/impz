import { formatHostLabel, formatImpRef } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';

interface TailnetServiceRefusal {
  readonly imp: Imp;
  readonly error: string;
}

export interface CollectedTailnetServices {
  // the imp of each service that can have a socket, a claimed imp too
  readonly named: ReadonlyMap<string, Imp>;

  // the part of them that a pass publishes
  readonly wanted: ReadonlyMap<string, Imp>;

  // the services of the claimed imps, which a pass neither writes nor takes away
  readonly kept: ReadonlySet<string>;
  readonly refused: readonly TailnetServiceRefusal[];
}

export function formatTailnetService(prefix: string, label: string): string {
  return `svc:${prefix}${label}`;
}

export function collectTailnetServices(
  listed: readonly Imp[],
  prefix: string,
): CollectedTailnetServices {
  const sharers = Map.groupBy(listed, (imp) => formatHostLabel(imp));

  const named = new Map<string, Imp>();
  const kept = new Set<string>();

  const refused: TailnetServiceRefusal[] = [];

  for (const [label, holders] of sharers) {
    const service = formatTailnetService(prefix, label);

    if (holders.some((holder) => holder.claim !== null)) {
      kept.add(service);
    }

    const error = findNameError(service, label, holders.length);

    for (const holder of holders) {
      if (error === null) {
        named.set(service, holder);
      } else if (holder.claim === null) {
        refused.push({
          imp: holder,
          error: `${error}, so ${formatImpRef(holder)} has no tailnet service: give it another project`,
        });
      }
    }
  }

  return {
    named,
    wanted: new Map([...named].filter(([, imp]) => imp.claim === null)),
    kept,
    refused,
  };
}

// a service name is one DNS label, so the prefix and the imp's label together stay within 63
const MAX_SERVICE_NAME_LENGTH = 63;

function findNameError(service: string, label: string, holders: number): string | null {
  const name = service.slice('svc:'.length);

  if (holders > 1) {
    return `two imps share the host label ${label}`;
  }

  if (name.endsWith('-')) {
    return `the service name ${name} ends in a hyphen, which a tailnet does not allow`;
  }

  if (name.length > MAX_SERVICE_NAME_LENGTH) {
    return `the service name ${name} is longer than the ${String(MAX_SERVICE_NAME_LENGTH)} characters a tailnet allows`;
  }

  return null;
}
