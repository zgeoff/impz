import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ServedServices } from '../../host-net/net/read-serve-ports';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { collectTailnetServices, formatTailnetService } from './collect-tailnet-services';
import { isExtraEntry, listServeEntries, readEntryTarget } from './service-serve';
import type { ServiceServe } from './service-serve';
import type { ServiceDefinition, ServicesApi, TailnetService } from './services-api';
import type { TailnetNamesConfig } from './tailnet-names-config';

// the tailnet policy must let tag:imp hosts serve this tag and members reach it
/* @internal */
export const SERVICE_TAG = 'tag:imp-svc';
const SERVICE_PORTS = ['tcp:80', 'tcp:443'];

interface TailnetNameFailure {
  readonly name: string;
  readonly error: string;
}

export interface TailnetNamesStatus {
  readonly live: number;
  readonly failed: readonly TailnetNameFailure[];
}

export interface TailnetNames {
  readonly runSync: () => Promise<void>;
  readonly trySync: () => Promise<void>;

  readonly readUrl: (impId: string) => string | null;
  readonly readStatus: () => TailnetNamesStatus;
}

export interface TailnetNamesDeps {
  readonly config: TailnetNamesConfig;
  readonly hostId: string;
  readonly db: ImpDatabase;
  readonly api: ServicesApi;
  readonly serve: ServiceServe;

  readonly dataDir: string;

  // the wake proxy's socket listeners, one per imp that has a service
  readonly sockets: {
    readonly sync: () => Promise<void>;
    readonly readPath: (impId: string) => string | null;
  };

  // a serve target on a slot's port, which an impd from before the sockets wrote
  readonly isSlotTarget: (target: string) => boolean;

  readonly isImpPresent: (label: string) => Promise<boolean>;

  readonly readSuffix: () => Promise<string | null>;
}

type NameState = { readonly live: true } | { readonly live: false; readonly error: string };

interface ImpNameState {
  readonly ref: string;
  readonly label: string;
  readonly state: NameState;
}

export function createTailnetNames(deps: TailnetNamesDeps): TailnetNames {
  const owner = `imp host ${deps.hostId}`;

  const states = new Map<string, ImpNameState>();

  const pass = createSemaphore(1);
  const view: { suffix: string | null } = { suffix: null };
  const toService = (label: string): string => formatTailnetService(deps.config.prefix, label);

  const isOurs = (service: TailnetService): boolean =>
    (service.tags ?? []).includes(SERVICE_TAG) && service.comment === owner;

  const writeState = (
    imp: Readonly<{ id: string; project: string | null; name: string }>,
    next: NameState,
  ): void => {
    const label = formatHostLabel(imp);
    const last = states.get(imp.id)?.state;

    if (!next.live && (last === undefined || last.live || last.error !== next.error)) {
      getImpdLogger('tailnet')
        .with({ imp: formatImpRef(imp) })
        .warning('tailnet names: {error}', { error: next.error });
    }

    if (next.live && last?.live !== true) {
      getImpdLogger('tailnet')
        .with({ imp: formatImpRef(imp) })
        .info('tailnet names: named {service}', { service: toService(label) });
    }

    states.set(imp.id, { ref: formatImpRef(imp), label, state: next });
  };

  const claimService = async (service: string, listed: TailnetService | undefined) => {
    if (listed !== undefined && !isOurs(listed)) {
      throw new Error(`${service} exists and this host does not own it`);
    }

    const definition: ServiceDefinition = {
      name: service,
      comment: owner,
      ports: SERVICE_PORTS,
      tags: [SERVICE_TAG],
    };

    if (listed !== undefined && isSameDefinition(listed, definition)) {
      return;
    }

    // The API has no conditional write, so a service someone makes between
    // this read and the PUT is overwritten; the read narrows that to the
    // time one request takes.
    const current = await deps.api.readService(service);

    if (current !== null && !isOurs(current)) {
      throw new Error(`${service} exists and this host does not own it`);
    }

    await deps.api.writeService(definition);
  };

  const publishTarget = async (service: string, imp: ImpRecord, stored: readonly string[]) => {
    const path = buildTailnetSocketPath(deps.dataDir, imp.id, service);

    if (deps.sockets.readPath(imp.id) !== path) {
      throw new Error(`impd does not serve the socket for ${service} yet`);
    }

    const target = `unix:${path}`;

    if (isSameEntries(stored, listServeEntries(target))) {
      return;
    }

    const readIsServed = (): boolean => deps.sockets.readPath(imp.id) === path;
    const lostMessage = `impd stopped serving the socket for ${service} while the service was written`;

    // a write sets only the two / handlers, so a handler someone added would stay; any other stored
    // config is replaced in place, so the service keeps a target while it changes
    try {
      if (stored.some((entry) => isExtraEntry(entry))) {
        await deps.serve.clearServe(service);
      }

      // the imp can go while the service is cleared or written, and its socket with it
      if (!readIsServed()) {
        throw new Error(lostMessage);
      }

      await deps.serve.writeServe(service, target);

      if (!readIsServed()) {
        throw new Error(lostMessage);
      }
    } catch (error) {
      await tryCleanUp(service, () => deps.serve.clearServe(service));

      throw error;
    }
  };

  // A service that an impd from before the sockets wrote targets a slot's port, and reaches whichever
  // imp holds that slot now. It needs no API call to find, so it goes before the API is read: a service
  // of a gone imp is cleared, and one of a current imp moves to its socket.
  const repairSlotServices = async (
    served: ServedServices,
    wanted: ReadonlyMap<string, ImpRecord>,
  ): Promise<boolean> => {
    let repaired = false;

    for (const [service, entries] of served) {
      const isSlotService = entries.some((entry) => deps.isSlotTarget(readEntryTarget(entry)));

      if (!isSlotService) {
        continue;
      }

      repaired = true;

      const imp = wanted.get(service);

      await tryCleanUp(service, async () => {
        if (imp === undefined) {
          await deps.serve.clearServe(service);

          return;
        }

        try {
          await publishTarget(service, imp, entries);
        } catch {
          await deps.serve.clearServe(service);
        }
      });
    }

    return repaired;
  };

  const removeService = async (service: string, isServed: boolean) => {
    const label = service.slice(`svc:${deps.config.prefix}`.length);

    const present = await deps.isImpPresent(label);

    if (present) {
      return;
    }

    if (isServed) {
      await deps.serve.clearServe(service);
    }

    await deps.api.removeService(service);

    getImpdLogger('tailnet').info('tailnet names: removed {service}, which no imp has', {
      service,
    });
  };

  const runPass = async (): Promise<void> => {
    view.suffix = await deps.readSuffix();

    await deps.sockets.sync();

    const listed = await listImps(deps.db);

    const imps = listed.filter((imp) => imp.moveState === null && imp.kind === 'user');
    const collected = collectTailnetServices(listed, deps.config.prefix);
    const wanted = collected.wanted;

    for (const refusal of collected.refused) {
      writeState(refusal.imp, { live: false, error: refusal.error });
    }

    const present = new Set(imps.map((imp) => imp.id));

    for (const id of states.keys()) {
      if (!present.has(id)) {
        states.delete(id);
      }
    }

    let services: readonly TailnetService[];
    let served: ServedServices;

    try {
      served = await deps.serve.readServed();

      const repaired = await repairSlotServices(served, wanted);

      if (repaired) {
        served = await deps.serve.readServed();
      }

      services = await deps.api.listServices();
    } catch (error) {
      for (const imp of wanted.values()) {
        writeState(imp, { live: false, error: getErrorMessage(error) });
      }

      return;
    }

    const byName = new Map(services.map((service) => [service.name, service]));

    for (const [service, imp] of wanted) {
      try {
        await claimService(service, byName.get(service));
        await publishTarget(service, imp, served.get(service) ?? []);

        writeState(imp, { live: true });
      } catch (error) {
        writeState(imp, { live: false, error: getErrorMessage(error) });
      }
    }

    for (const service of services) {
      if (isOurs(service) && !wanted.has(service.name)) {
        await tryCleanUp(service.name, () => removeService(service.name, served.has(service.name)));
      }
    }

    for (const service of served.keys()) {
      if (!wanted.has(service) && !byName.has(service)) {
        await tryCleanUp(service, () => deps.serve.clearServe(service));
      }
    }
  };

  return {
    runSync: () => pass.run(runPass),
    trySync: async () => {
      try {
        await pass.run(runPass);
      } catch (error) {
        getImpdLogger('tailnet').warning('tailnet names: the pass failed: {error}', {
          error: getErrorMessage(error),
        });
      }
    },
    readUrl: (impId) => {
      const named = states.get(impId);

      return named?.state.live === true && view.suffix !== null
        ? `https://${deps.config.prefix}${named.label}.${view.suffix}`
        : null;
    },
    readStatus: () => {
      const failed: TailnetNameFailure[] = [];
      let live = 0;

      for (const named of states.values()) {
        if (named.state.live) {
          live += 1;
        } else {
          failed.push({ name: named.ref, error: named.state.error });
        }
      }

      return { live, failed };
    },
  };
}

function isSameDefinition(service: TailnetService, definition: ServiceDefinition): boolean {
  return isSameEntries(service.ports ?? [], definition.ports);
}

function isSameEntries(have: readonly string[], want: readonly string[]): boolean {
  return have.length === want.length && want.every((entry) => have.includes(entry));
}

async function tryCleanUp(service: string, remove: () => Promise<void>): Promise<void> {
  try {
    await remove();
  } catch (error) {
    getImpdLogger('tailnet').warning('tailnet names: cleaning up {service}: {error}', {
      service,
      error: getErrorMessage(error),
    });
  }
}
