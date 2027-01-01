import type { Imp as ImpView } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpFieldSnapshot } from '../api/types';
import type { Config } from '../config';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { StoredImp } from '../core/write-imp/stored-imp';
import { createBaseViews } from '../features/imps-api/create-base-views';
import type { BaseViewDeps, SeenImp } from '../features/imps-api/types';
import { readShares } from '../platform/process/read-shares';
import { toImpFieldSnapshot } from './to-imp-field-snapshot';

interface ImpViewSources {
  readonly imps: {
    readonly tracker: { readonly count: (id: string, kind: 'proxy') => number };
    readonly readMemory: (
      vmID: string,
    ) => Promise<{ readonly ramMib: number | null; readonly rssMib: number | null }>;
    readonly readPluggedMib: (id: string) => number | undefined;
    readonly readBootStatus: (imp: Pick<StoredImp, 'id' | 'state'>) => Promise<object>;
  };

  // the fields that each early part measures, by the name of the part
  readonly fieldPresenters: readonly {
    readonly name: string;
    readonly present: (imp: ImpFieldSnapshot) => Promise<object>;
  }[];
  readonly readDiskUsage: BaseViewDeps['readDiskUsage'];
}

// The views of stored imps, for the calls on imps and for each other part that shows one.
export function wireImpViews(
  config: Pick<Config, 'proxyPort' | 'subnet' | 'portBase'>,
  clock: Pick<Clock, 'now' | 'schedule'>,
  sources: ImpViewSources,
) {
  const imps = sources.imps;

  const toSeenImp = (imp: StoredImp, atMs = clock.now()): SeenImp => ({
    ...imp,
    imageName: imp.imageName ?? 'unknown',
    awakeMs: imp.awakeMs + (imp.awakeSinceMs === null ? 0 : Math.max(0, atMs - imp.awakeSinceMs)),
  });

  const readMemory = async (imp: SeenImp): Promise<object> => {
    if (imp.state !== 'running' || imp.vmID === null) {
      return {};
    }

    const memory = await imps.readMemory(imp.vmID);

    const pluggedMib = imps.readPluggedMib(imp.id);

    return {
      ...(memory.ramMib !== null && { ramMib: memory.ramMib }),
      ...(memory.rssMib !== null && { rssMib: memory.rssMib }),
      ...(pluggedMib !== undefined && { pluggedMib }),
    };
  };

  const views = createBaseViews({
    now: clock.now,
    findPort: (slot) => deriveSlotAddress(slot, config).tailnetPort,
    formatLocalURL: (label) => `http://${label}.imp.localhost:${String(config.proxyPort)}`,
    readDiskUsage: sources.readDiskUsage,
    countProxyUses: (impID) => imps.tracker.count(impID, 'proxy'),
    readShares: (seen) =>
      readShares(clock, [
        { name: 'resources', read: () => Promise.all(seen.map((imp) => readMemory(imp))) },
        ...sources.fieldPresenters.map((part) => ({
          name: part.name,
          read: () => Promise.all(seen.map((imp) => part.present(toImpFieldSnapshot(imp)))),
        })),
        { name: 'boot', read: () => Promise.all(seen.map((imp) => imps.readBootStatus(imp))) },
      ]),
  });

  const readViews = (listed: readonly StoredImp[]): Promise<ImpView[]> => {
    const nowMs = clock.now();

    return views.readViews(listed.map((imp) => toSeenImp(imp, nowMs)));
  };

  const readView = async (imp: StoredImp): Promise<ImpView> => {
    const [view] = await readViews([imp]);

    invariant(view);

    return view;
  };

  return {
    toSeenImp,
    readBaseViews: views.readViews,
    readViews,
    toApi: readView,
    showThen: (imp: StoredImp, atMs: number) => views.showCore(toSeenImp(imp, atMs), atMs),
  };
}

export type WiredImpViews = ReturnType<typeof wireImpViews>;
