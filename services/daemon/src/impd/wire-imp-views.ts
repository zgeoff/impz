import type { Imp as ImpView } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Config } from '../config';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import { buildCoreImp } from '../core/write-imp/read-core-imp';
import type { ImpRecord } from '../platform/db/list-imps';
import { readShares } from '../platform/process/read-shares';
import { createBaseViews } from './create-parts';
import type { BaseViewDeps, ImpsAPIDeps, SeenImp } from './create-parts';

type SharedImp = Pick<
  ImpRecord,
  'id' | 'state' | 'vmId' | 'wakeCount' | 'awakeMs' | 'sleptAt' | 'sleepVMID'
>;

interface ImpViewSources {
  readonly imps: {
    readonly tracker: { readonly count: (id: string, kind: 'proxy') => number };
    readonly readMemory: (
      vmID: string,
    ) => Promise<{ readonly ramMib: number | null; readonly rssMib: number | null }>;
    readonly readPluggedMib: (id: string) => number | undefined;
    readonly readBootStatus: (imp: Pick<ImpRecord, 'id' | 'state'>) => Promise<object>;
  };

  // the fields that each early part measures, by the name of the part
  readonly fieldPresenters: readonly {
    readonly name: string;
    readonly present: (imp: SharedImp) => Promise<object>;
  }[];
  readonly readDiskUsage: BaseViewDeps['readDiskUsage'];
  readonly urlReaders: Pick<
    ImpsAPIDeps['urls'],
    'formatHTTPSURL' | 'readPublicURL' | 'readServiceURL'
  >;

  // An older tailnet node can hold the configured name, so the live name can differ from it.
  readonly readTailnetHostname: () => Promise<string | null>;
}

// The views of stored imps, for the calls on imps and for each other part that shows one.
export function wireImpViews(
  config: Pick<
    Config,
    'proxyPort' | 'subnet' | 'portBase' | 'tailscaleEnabled' | 'tailscaleHostname'
  >,
  clock: Pick<Clock, 'now' | 'schedule'>,
  sources: ImpViewSources,
) {
  const imps = sources.imps;

  const addresses = {
    findPort: (slot: number) => deriveSlotAddress(slot, config).tailnetPort,
    formatLocalURL: (label: string) => `http://${label}.imp.localhost:${String(config.proxyPort)}`,
  };

  const toSeenImp = (record: ImpRecord, atMs = clock.now()): SeenImp => ({
    ...buildCoreImp(record, [], { isBusy: () => false, uses: () => ({}) }),
    imageName: record.imageName ?? 'unknown',
    kind: record.kind,
    ip: record.ip,
    sleepVMID: record.sleepVMID,
    awakeMs:
      record.awakeMs +
      (record.awakeSince === null ? 0 : Math.max(0, atMs - record.awakeSince.getTime())),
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
    ...addresses,
    readDiskUsage: sources.readDiskUsage,
    countProxyUses: (impID) => imps.tracker.count(impID, 'proxy'),
    readShares: (seen) =>
      readShares(clock, [
        { name: 'resources', read: () => Promise.all(seen.map((imp) => readMemory(imp))) },
        ...sources.fieldPresenters.map((part) => ({
          name: part.name,
          read: () => Promise.all(seen.map((imp) => part.present(toSharedImp(imp)))),
        })),
        { name: 'boot', read: () => Promise.all(seen.map((imp) => imps.readBootStatus(imp))) },
      ]),
  });

  const readViews = (records: readonly ImpRecord[]): Promise<ImpView[]> => {
    const nowMs = clock.now();

    return views.readViews(records.map((record) => toSeenImp(record, nowMs)));
  };

  const readView = async (record: ImpRecord): Promise<ImpView> => {
    const [view] = await readViews([record]);

    invariant(view);

    return view;
  };

  const readTailnetHost = async () => {
    const live = await sources.readTailnetHostname();

    return live ?? config.tailscaleHostname;
  };

  return {
    toSeenImp,
    readBaseViews: views.readViews,
    readViews,
    toApi: readView,
    readRecordApi: (record: ImpRecord, atMs: number) =>
      views.showCore(toSeenImp(record, atMs), atMs),
    urls: {
      ...addresses,
      ...sources.urlReaders,
      readTailnetHost: config.tailscaleEnabled ? readTailnetHost : null,
    },
  };
}

export type WiredImpViews = ReturnType<typeof wireImpViews>;

function toSharedImp(imp: SeenImp): SharedImp {
  return {
    id: imp.id,
    state: imp.state,
    vmId: imp.vmID,
    wakeCount: imp.wakes,
    awakeMs: imp.awakeMs,
    sleptAt: imp.sleptAtMs === null ? null : new Date(imp.sleptAtMs),
    sleepVMID: imp.sleepVMID,
  };
}
