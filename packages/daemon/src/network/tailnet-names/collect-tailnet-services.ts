import { formatHostLabel, formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';

// a service name is one DNS label, so the prefix and the imp's label together stay within 63
const MAX_SERVICE_NAME_LENGTH = 63;

export interface TailnetServiceRefusal {
  readonly imp: ImpRecord;
  readonly error: string;
}

export interface CollectedTailnetServices {
  readonly wanted: ReadonlyMap<string, ImpRecord>;
  readonly refused: readonly TailnetServiceRefusal[];
}

export function formatTailnetService(prefix: string, label: string): string {
  return `svc:${prefix}${label}`;
}

export function collectTailnetServices(
  listed: readonly ImpRecord[],
  prefix: string,
): CollectedTailnetServices {
  const imps = new Set(listed.filter((imp) => imp.moveState === null && imp.kind === 'user'));

  // Every row counts as a holder of its label, a moving or builder row too, because the listeners
  // look the label up among all rows and serve none when more than one holds it.
  const sharers = Map.groupBy(listed, (imp) => formatHostLabel(imp));

  const wanted = new Map<string, ImpRecord>();

  const refused: TailnetServiceRefusal[] = [];

  for (const [label, holders] of sharers) {
    const service = formatTailnetService(prefix, label);
    const named = holders.filter((holder) => imps.has(holder));
    const [holder] = named;

    if (holder === undefined) {
      continue;
    }

    if (holders.length > 1) {
      for (const sharer of named) {
        refused.push({
          imp: sharer,
          error: `${formatImpRef(sharer)} shares its host label ${label} with another imp, so no imp has the service ${service}`,
        });
      }
    } else if (service.endsWith('-')) {
      refused.push({
        imp: holder,
        error: `the service name ${service.slice('svc:'.length)} ends in a hyphen, which a tailnet does not allow, so ${formatImpRef(holder)} has no tailnet service`,
      });
    } else if (service.length - 'svc:'.length > MAX_SERVICE_NAME_LENGTH) {
      refused.push({
        imp: holder,
        error: `the service name ${service.slice('svc:'.length)} is longer than the ${String(MAX_SERVICE_NAME_LENGTH)} characters a tailnet allows, so ${formatImpRef(holder)} has no tailnet service`,
      });
    } else {
      wanted.set(service, holder);
    }
  }

  return { wanted, refused };
}
