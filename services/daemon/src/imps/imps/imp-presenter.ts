import { formatHostLabel, formatServiceLabel } from '@impz/api';
import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listLeases } from '../../platform/db/list-leases';
import type { LeaseRecord } from '../../platform/db/list-leases';
import { readShares } from '../../platform/process/read-shares';
import type { ImpHttpsConfig } from '../imps-config';
import { readBootStatus } from './boot-status';
import { findImpHandle } from './find-imp-handle';
import { MIB } from './grow-disk-file';
import type { ImpContext } from './imp-context';
import { countSessions } from './sessions/count-sessions';

export interface ImpUrls {
  readonly local: string;

  readonly https: string | null;

  readonly public: string | null;

  readonly service: string | null;
  readonly tailnet: string | null;

  // the address of each service that has a port, by service name
  readonly services: readonly ServiceUrls[];
}

interface ServiceUrls {
  readonly name: string;
  readonly port: number;
  readonly local: string;
  readonly https: string | null;
}

const presentedLeases = new WeakMap<Imp, readonly LeaseRecord[]>();

export function readPresentedLeases(imp: Imp): readonly LeaseRecord[] | undefined {
  return presentedLeases.get(imp);
}

export interface ImpPresenter {
  readonly readApi: (imp: ImpRecord) => Promise<Imp>;
  readonly readApiList: (imps: readonly ImpRecord[]) => Promise<Imp[]>;
  readonly readUrls: (imp: ImpRecord) => Promise<ImpUrls>;
}

export function createImpPresenter(
  context: ImpContext,
  readSilentSince: (id: string) => Date | null,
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
          https: buildHttpsUrl(label, context.config.https),
        };
      });

  const readApiImp = (imp: ImpRecord, imageName: string, leases: readonly LeaseRecord[]): Imp => {
    const api: Imp = {
      id: imp.id,
      name: imp.name,
      image: imageName,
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

    if (imp.holdUntil !== null && imp.holdUntil.getTime() > context.now()) {
      api.holdUntil = imp.holdUntil;
    }

    api.leases = { leases: [], otherCount: leases.length };

    if (imp.error !== null) {
      api.error = imp.error;
    }

    if (imp.moveState !== null) {
      api.move = imp.moveState;
    }

    const diskUsage = context.readDiskUsage(imp.id);

    if (diskUsage !== undefined) {
      api.diskUsage = diskUsage;
    }

    api.cpu = imp.cpu;
    api.resources = readAccounting(imp);

    presentedLeases.set(api, leases);

    return api;
  };

  const readAccounting = (imp: ImpRecord) => ({
    wakeCount: imp.wakeCount,
    awakeMs:
      imp.awakeMs +
      (imp.awakeSince === null ? 0 : Math.max(0, context.now() - imp.awakeSince.getTime())),
  });

  const readUsage = async (imp: ImpRecord): Promise<Partial<Imp>> => {
    const handle = findImpHandle(imp);

    if (imp.state !== 'running' || handle === null) {
      return {};
    }

    const sample = await context.resources.readSample({
      impId: imp.id,
      handle,
      tap: context.findAddress(imp.slot).tap,
    });

    const pluggedMib = context.pluggedSizes.read(imp.id);
    const { ramMib, rssMib, ...measurement } = sample;

    return {
      ...(ramMib !== null && { ramMib }),
      ...(rssMib !== null && { rssMib }),
      ...(pluggedMib !== undefined && { pluggedMib }),
      resources: { ...readAccounting(imp), sample: measurement },
    };
  };

  const readSessions = async (imp: ImpRecord): Promise<Partial<Imp>> => {
    const api: Partial<Imp> = {};

    const sessions = await countSessions(context, imp);

    if (sessions !== undefined) {
      api.sessions = sessions;
    }

    return api;
  };

  const readWatchdog = (imp: ImpRecord): Partial<Imp> => {
    const silentSince = imp.state === 'running' ? readSilentSince(imp.id) : null;

    return silentSince === null ? {} : { agentSilentSince: silentSince };
  };

  const readGuestActivity = (imp: ImpRecord): Partial<Imp> => {
    const api: Partial<Imp> = {};
    const inner = imp.state === 'running' ? context.inners.read(imp.id) : undefined;

    if (inner !== undefined) {
      api.inner = {
        up: inner.up,
        restarts: inner.restarts,
        ...(inner.lastError !== undefined && { lastError: inner.lastError }),
      };
    }

    return api;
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

    const [leases, { values, missing }] = await Promise.all([
      listLeases(
        context.db,
        context.now(),
        imps.map((imp) => imp.id),
      ),
      readShares(context.clock, [
        { name: 'resources', read: () => Promise.all(imps.map((imp) => readUsage(imp))) },
        {
          name: 'sessions',
          read: () => Promise.all(imps.map((imp) => readSessions(imp))),
        },
        { name: 'watchdog', read: () => Promise.resolve(imps.map((imp) => readWatchdog(imp))) },
        {
          name: 'guest-activity',
          read: () => Promise.resolve(imps.map((imp) => readGuestActivity(imp))),
        },
        { name: 'boot', read: () => Promise.all(imps.map((imp) => readBoot(imp))) },
      ]),
    ]);

    const byImp = Map.groupBy(leases, (lease) => lease.impId);

    return imps.map((imp, index) => {
      const view = readApiImp(imp, imp.imageName ?? 'unknown', byImp.get(imp.id) ?? []);

      for (const fields of values) {
        Object.assign(view, fields[index]);
      }

      if (missing.length > 0) {
        view.missing = missing;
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
    readUrls: async (imp) => {
      const local = buildLocalUrl(formatHostLabel(imp));
      const https = buildHttpsUrl(formatHostLabel(imp), context.config.https);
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

function buildHttpsUrl(label: string, https: ImpHttpsConfig | null): string | null {
  if (https === null) {
    return null;
  }

  const port = https.httpsPort === 443 ? '' : `:${String(https.httpsPort)}`;

  return `https://${label}.${https.domain}${port}`;
}

// Docker publishes the public listener as 443, so the URL has no port.
function buildPublicUrl(imp: ImpRecord, https: ImpHttpsConfig | null): string | null {
  if (imp.publicAuth === null || https === null || https.public === null) {
    return null;
  }

  return `https://${formatHostLabel(imp)}.${https.domain}`;
}
