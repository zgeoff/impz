import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import type { ServedServices } from '../../host-net/net/read-serve-ports';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { collectServiceActions } from './collect-service-actions';
import type { ServiceAction, ServiceFacts } from './collect-service-actions';
import { collectTailnetServices, formatTailnetService } from './collect-tailnet-services';
import type { TailnetSockets } from './serve-tailnet-sockets';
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

interface TailnetNamesStatus {
  readonly live: number;
  readonly failed: readonly TailnetNameFailure[];
}

export interface TailnetNames {
  readonly runSync: () => Promise<void>;
  readonly trySync: () => Promise<void>;

  // null until a pass has published the imp's current host label: the last published name can be
  // one that the imp left, and no longer answers
  readonly readUrl: (imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>) => string | null;
  readonly readStatus: () => TailnetNamesStatus;

  // ends the connections made through the imp's last name
  readonly closeSocket: (impId: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

export interface TailnetNamesDeps {
  readonly config: TailnetNamesConfig;
  readonly hostId: string;
  readonly db: ImpDatabase;
  readonly api: ServicesApi;
  readonly serve: ServiceServe;

  readonly dataDir: string;

  readonly sockets: TailnetSockets;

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

  // returns false when the service turns out to have another owner
  const claimService = async (service: string): Promise<boolean> => {
    // The API has no conditional write, so a service someone makes between
    // this read and the PUT is overwritten; the read narrows that to the
    // time one request takes.
    const current = await deps.api.readService(service);

    if (current !== null && !isOurs(current)) {
      return false;
    }

    const definition: ServiceDefinition = {
      name: service,
      comment: owner,
      ports: SERVICE_PORTS,
      tags: [SERVICE_TAG],
    };

    await deps.api.writeService(definition);

    return true;
  };

  const publishService = async (action: Extract<ServiceAction<ImpRecord>, { kind: 'publish' }>) => {
    const service = action.service;
    const imp = action.imp;
    const path = buildTailnetSocketPath(deps.dataDir, imp.id, service);
    const written = { value: false };

    try {
      if (!action.isClaimed && !(await claimService(service))) {
        if (action.stored !== 'none') {
          await tryCleanUp(service, () => deps.serve.clearServe(service));
        }

        writeState(imp, { live: false, error: `${service} exists and this host does not own it` });

        return;
      }

      if (deps.sockets.readSocketPath(imp.id) !== path) {
        throw new Error(`impd does not serve the socket for ${service} yet`);
      }

      if (action.stored !== 'current') {
        await deps.serve.writeServe(service, path);

        written.value = true;

        // the imp can go while the service is written, and its socket with it
        if (deps.sockets.readSocketPath(imp.id) !== path) {
          throw new Error(
            `impd stopped serving the socket for ${service} while the service was written`,
          );
        }
      }

      writeState(imp, { live: true });
    } catch (error) {
      // a target other than the imp's served socket must not outlive a pass that failed to replace it
      if (action.stored === 'stale' || written.value) {
        await tryCleanUp(service, () => deps.serve.clearServe(service));
      }

      writeState(imp, { live: false, error: getErrorMessage(error) });
    }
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
    const current = await listImps(deps.db);

    // the sockets come first, so tailscaled being down holds up none of them
    await deps.sockets.syncSockets(current);

    view.suffix = await deps.readSuffix();

    const listed = await listImps(deps.db);

    const imps = listed.filter((imp) => imp.claim === undefined);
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

    let served: ServedServices;

    try {
      served = await deps.serve.readServed();
    } catch (error) {
      for (const imp of wanted.values()) {
        writeState(imp, { live: false, error: getErrorMessage(error) });
      }

      return;
    }

    const actions = collectServiceActions({
      dataDir: deps.dataDir,
      served,
      wanted,
      listed: await readListed(),
      isOwned: isOurs,
      isClaimed: (service) => isOurs(service) && isSameEntries(service.ports ?? [], SERVICE_PORTS),
      isSlotTarget: deps.isSlotTarget,
    });

    for (const action of actions) {
      await match(action)
        .with({ kind: 'publish' }, (publish) => publishService(publish))
        .with({ kind: 'refuse' }, (refusal) => {
          writeState(refusal.imp, { live: false, error: refusal.error });
        })
        .with({ kind: 'clear' }, (clear) =>
          tryCleanUp(clear.service, () => deps.serve.clearServe(clear.service)),
        )
        .with({ kind: 'remove' }, (removal) =>
          tryCleanUp(removal.service, () => removeService(removal.service, removal.isServed)),
        )
        .exhaustive();
    }
  };

  const readListed = async (): Promise<ServiceFacts<ImpRecord>['listed']> => {
    try {
      return { ok: true, services: await deps.api.listServices() };
    } catch (error) {
      return { ok: false, error: getErrorMessage(error) };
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
    readUrl: (imp) => {
      const named = states.get(imp.id);

      return named?.state.live === true &&
        named.label === formatHostLabel(imp) &&
        view.suffix !== null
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
    closeSocket: deps.sockets.closeSocket,
    stop: deps.sockets.stopSockets,
  };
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
