import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { listServeEntries, parseEntryTarget } from './service-serve';
import type { ServedServices } from './service-serve';
import type { TailnetService } from './services-api';

// what this host serves for a service now: nothing, the wanted two handlers, or anything else
type StoredServe = 'none' | 'current' | 'stale';

export type ServiceAction<Imp> =
  | {
      readonly kind: 'publish';
      readonly service: string;
      readonly imp: Imp;
      readonly isClaimed: boolean;
      readonly stored: StoredServe;
    }
  | { readonly kind: 'refuse'; readonly imp: Imp; readonly error: string }
  | { readonly kind: 'clear'; readonly service: string }
  | { readonly kind: 'remove'; readonly service: string; readonly isServed: boolean };

export interface ServiceFacts<Imp> {
  readonly dataDir: string;

  readonly served: ServedServices;
  readonly wanted: ReadonlyMap<string, Imp>;

  // services that stay as they are, for as long as somebody has a claim on their imp
  readonly kept: ReadonlySet<string>;

  // the tailnet's services, or the error its read failed with
  readonly listed:
    | { readonly ok: true; readonly services: readonly TailnetService[] }
    | { readonly ok: false; readonly error: string };

  readonly isOwned: (service: TailnetService) => boolean;

  // owned, and already holds the definition this host writes
  readonly isClaimed: (service: TailnetService) => boolean;

  readonly isSlotTarget: (target: string) => boolean;
}

export function formatOwnerError(service: string): string {
  return `${service} exists and this host does not own it: remove that service from the tailnet, or give the imp another project`;
}

export function collectServiceActions<Imp extends { readonly id: string }>(
  facts: ServiceFacts<Imp>,
): ServiceAction<Imp>[] {
  const served = facts.served;
  const wanted = facts.wanted;
  const listed = facts.listed;

  if (!listed.ok) {
    return [
      ...[...wanted.values()].map((imp) => ({ kind: 'refuse' as const, imp, error: listed.error })),

      // a slot's target reaches whichever imp holds the slot now, so it goes though the owner is unknown
      ...[...served]
        .filter(([, entries]) =>
          entries.some((entry) => facts.isSlotTarget(parseEntryTarget(entry))),
        )
        .map(([service]) => ({ kind: 'clear' as const, service })),
    ];
  }

  const byName = new Map(listed.services.map((service) => [service.name, service]));

  const actions: ServiceAction<Imp>[] = [];

  for (const [service, imp] of wanted) {
    const holder = byName.get(service);

    if (holder !== undefined && !facts.isOwned(holder)) {
      actions.push({
        kind: 'refuse',
        imp,
        error: formatOwnerError(service),
      });

      if (served.has(service)) {
        actions.push({ kind: 'clear', service });
      }

      continue;
    }

    actions.push({
      kind: 'publish',
      service,
      imp,
      isClaimed: holder !== undefined && facts.isClaimed(holder),
      stored: pickStoredServe(served.get(service), facts.dataDir, imp.id, service),
    });
  }

  const isUnwanted = (service: string): boolean => !wanted.has(service) && !facts.kept.has(service);

  for (const service of listed.services) {
    if (facts.isOwned(service) && isUnwanted(service.name)) {
      actions.push({ kind: 'remove', service: service.name, isServed: served.has(service.name) });
    }
  }

  for (const service of served.keys()) {
    const holder = byName.get(service);

    if (isUnwanted(service) && (holder === undefined || !facts.isOwned(holder))) {
      actions.push({ kind: 'clear', service });
    }
  }

  return actions;
}

function pickStoredServe(
  entries: readonly string[] | undefined,
  dataDir: string,
  impId: string,
  service: string,
): StoredServe {
  if (entries === undefined) {
    return 'none';
  }

  const want = listServeEntries(`unix:${buildTailnetSocketPath(dataDir, impId, service)}`);

  return entries.length === want.length && want.every((entry) => entries.includes(entry))
    ? 'current'
    : 'stale';
}
