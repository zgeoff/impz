import { formatHostLabel, formatServiceLabel } from '@impz/api';
import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readShares } from '../../platform/process/read-shares';
import type { ImpHttpsConfig } from '../imps-config';
import { readBootStatus } from './boot-status';
import { findImpHandle } from './find-imp-handle';
import { MIB } from './grow-disk-file';
import type { ImpContext } from './imp-context';

interface ServiceUrls {
  readonly name: string;
  readonly port: number;
  readonly local: string;
  readonly https: string | null;
}

export interface ImpUrls {
  readonly local: string;

  readonly https: string | null;

  readonly public: string | null;

  readonly service: string | null;
  readonly tailnet: string | null;

  // the address of each service that has a port, by service name
  readonly services: readonly ServiceUrls[];
}

export interface ImpPresenter {
  readonly readApi: (imp: ImpRecord) => Promise<Imp>;
  readonly readApiList: (imps: readonly ImpRecord[]) => Promise<Imp[]>;

  // The fields that the record itself holds. The rest say how the imp is now, which a caller who
  // lost sight of it since may not read.
  readonly readRecordApi: (imp: ImpRecord, atMs: number) => Imp;
  readonly readUrls: (imp: ImpRecord) => Promise<ImpUrls>;
}

export function createImpPresenter(
  context: ImpContext,
  readSilentSince: (imp: ImpRecord) => Date | null,
  fieldPresenters: readonly {
    readonly name: string;
    readonly present: (
      imp: Pick<ImpRecord, 'id' | 'state' | 'vmId' | 'wakeCount' | 'sleptAt' | 'sleepVMID'>,
    ) => Promise<object>;
  }[],
): ImpPresenter {
  const buildLocalUrl = (label: string): string =>
    `http://${label}.imp.localhost:${String(context.config.proxyPort)}`;

  const listServiceUrls = (imp: ImpRecord): ServiceUrls[] =>
    Object.entries(imp.servicePorts)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, port]) => {
        const label = formatServiceLabel(imp, name);

        return {
          name,
          port,
          local: buildLocalUrl(label),
          https: context.formatHttpsUrl(label),
        };
      });

  const readRecordApi = (imp: ImpRecord, atMs: number): Imp => {
    const api: Imp = {
      id: imp.id,
      name: imp.name,
      image: imp.imageName ?? 'unknown',
      state: imp.state,
      kind: imp.kind,
      vcpus: imp.vcpus,
      memoryMib: imp.memoryMib,
      diskMib: Math.ceil(imp.diskBytes / MIB),
      ip: imp.ip,
      slot: imp.slot,
      port: context.findAddress(imp.slot).tailnetPort,
      httpPort: imp.httpPort,
      url: buildLocalUrl(formatHostLabel(imp)),
      createdAt: imp.createdAt,
      lastActiveAt: imp.lastActiveAt,
    };

    if (imp.project !== null) {
      api.project = imp.project;
    }

    if (Object.keys(imp.labels).length > 0) {
      api.labels = imp.labels;
    }

    if (imp.owner !== null) {
      api.owner = imp.owner;
    }

    if (imp.maxMemoryMib > imp.memoryMib) {
      api.maxMemoryMib = imp.maxMemoryMib;
    }

    if (imp.lastRequestAt !== null) {
      api.lastRequestAt = imp.lastRequestAt;
    }

    if (imp.sleptAt !== null) {
      api.sleptAt = imp.sleptAt;
    }

    if (!imp.isBackedUp) {
      api.backup = false;
    }

    if (imp.publicAuth !== null) {
      api.public = { auth: imp.publicAuth };
    }

    if (imp.holdUntil !== null && imp.holdUntil.getTime() > atMs) {
      api.holdUntil = imp.holdUntil;
    }

    if (imp.error !== null) {
      api.error = imp.error;
    }

    if (imp.moveState !== null) {
      api.move = imp.moveState;
    }

    api.cpu = imp.cpu;
    api.resources = buildAccounting(imp, atMs);

    return api;
  };

  const readUsage = async (imp: ImpRecord): Promise<Partial<Imp>> => {
    const handle = findImpHandle(imp);

    if (imp.state !== 'running' || handle === null) {
      return {};
    }

    const sample = await context.resources.readSample({
      impId: imp.id,
      handle,
      tap: context.findUsageInterface(imp),
    });

    const pluggedMib = context.pluggedSizes.read(imp.id);
    const { ramMib, rssMib, ...measurement } = sample;

    return {
      ...(ramMib !== null && { ramMib }),
      ...(rssMib !== null && { rssMib }),
      ...(pluggedMib !== undefined && { pluggedMib }),
      resources: { ...buildAccounting(imp, context.now()), sample: measurement },
    };
  };

  const readWatchdog = (imp: ImpRecord): Partial<Imp> => {
    const silentSince = imp.state === 'running' ? readSilentSince(imp) : null;

    return silentSince === null ? {} : { agentSilentSince: silentSince };
  };

  const readBoot = async (imp: ImpRecord): Promise<Partial<Imp>> => {
    const paths = context.findPaths(imp.id);
    const sleptMeta = imp.state === 'sleeping' ? await context.sleepMemory.readMeta(imp.id) : null;

    return readBootStatus(imp, paths, context.identity, sleptMeta);
  };

  const readApiList = async (imps: readonly ImpRecord[]) => {
    if (imps.length === 0) {
      return [];
    }

    const shares = await readShares(context.clock, [
      { name: 'resources', read: () => Promise.all(imps.map((imp) => readUsage(imp))) },
      { name: 'watchdog', read: () => Promise.resolve(imps.map((imp) => readWatchdog(imp))) },
      ...fieldPresenters.map((provider) => ({
        name: provider.name,
        read: () => Promise.all(imps.map((imp) => provider.present(imp))),
      })),
      { name: 'boot', read: () => Promise.all(imps.map((imp) => readBoot(imp))) },
    ]);

    return imps.map((imp, index) => {
      const view = readRecordApi(imp, context.now());
      const diskUsage = context.readDiskUsage(imp.id);

      // a proxied stream or WebSocket that stays open counts as a request for its whole life
      if (context.tracker.count(imp.id, 'proxy') > 0) {
        view.lastRequestAt = new Date(context.now());
      }

      if (diskUsage !== undefined) {
        view.diskUsage = diskUsage;
      }

      for (const fields of shares.values) {
        Object.assign(view, fields[index]);
      }

      if (shares.missing.length > 0) {
        view.missing = shares.missing;
      }

      return view;
    });
  };

  return {
    readApi: async (imp) => {
      const [view] = await readApiList([imp]);

      invariant(view);

      return view;
    },
    readApiList,
    readRecordApi,
    readUrls: async (imp) => {
      const local = buildLocalUrl(formatHostLabel(imp));
      const https = context.formatHttpsUrl(formatHostLabel(imp));
      const services = listServiceUrls(imp);
      const service = context.readServiceUrl(imp);
      const publicUrl = buildPublicUrl(imp, context.config.https);

      if (!context.config.tailscaleEnabled) {
        return { local, https, public: publicUrl, service, tailnet: null, services };
      }

      const live =
        context.readTailnetHostname === undefined ? null : await context.readTailnetHostname();

      const host = live ?? context.config.tailscaleHostname;
      const port = context.findAddress(imp.slot).tailnetPort;

      return {
        local,
        https,
        public: publicUrl,
        service,
        tailnet: `http://${host}:${String(port)}`,
        services,
      };
    },
  };
}

function buildAccounting(imp: ImpRecord, atMs: number) {
  const awakeForMs = imp.awakeSince === null ? 0 : Math.max(0, atMs - imp.awakeSince.getTime());

  return { wakeCount: imp.wakeCount, awakeMs: imp.awakeMs + awakeForMs };
}

// Docker publishes the public listener as 443, so the URL has no port.
function buildPublicUrl(imp: ImpRecord, https: ImpHttpsConfig | null): string | null {
  if (imp.publicAuth === null || https === null || https.public === null) {
    return null;
  }

  return `https://${formatHostLabel(imp)}.${https.domain}`;
}
