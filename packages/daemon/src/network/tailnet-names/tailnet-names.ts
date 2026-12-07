import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ServedServices } from '../../host-net/net/read-serve-ports';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { listServeEntries } from './service-serve';
import type { ServiceServe } from './service-serve';
import type { ServiceDefinition, ServicesApi, TailnetService } from './services-api';
import type { TailnetNamesConfig } from './tailnet-names-config';

// the tailnet policy must let tag:imp hosts serve this tag and members reach it
/* @internal */
export const SERVICE_TAG = 'tag:imp-svc';
const SERVICE_PORTS = ['tcp:80', 'tcp:443'];

// a service name is one DNS label, so the prefix and the imp's label together stay within 63
const MAX_SERVICE_NAME_LENGTH = 63;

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

  readonly findPort: (slot: number) => number;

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
  const toService = (label: string): string => `svc:${deps.config.prefix}${label}`;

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

    const listed = await listImps(deps.db);

    const imps = listed.filter((imp) => imp.moveState === null && imp.kind === 'user');

    // Every row counts as a holder of its label, a moving or builder row too, because the listeners
    // look the label up among all rows and serve none when more than one holds it.
    const sharers = Map.groupBy(listed, (imp) => formatHostLabel(imp));

    const wanted = new Map<string, (typeof imps)[number]>();

    for (const [label, holders] of sharers) {
      const service = toService(label);
      const named = holders.filter((holder) => imps.includes(holder));
      const [holder] = named;

      if (holder === undefined) {
        continue;
      }

      if (holders.length > 1) {
        for (const sharer of named) {
          writeState(sharer, {
            live: false,
            error: `${formatImpRef(sharer)} shares its host label ${label} with another imp, so no imp has the service ${service}`,
          });
        }
      } else if (service.endsWith('-')) {
        writeState(holder, {
          live: false,
          error: `the service name ${service.slice('svc:'.length)} ends in a hyphen, which a tailnet does not allow, so ${formatImpRef(holder)} has no tailnet service`,
        });
      } else if (service.length - 'svc:'.length > MAX_SERVICE_NAME_LENGTH) {
        writeState(holder, {
          live: false,
          error: `the service name ${service.slice('svc:'.length)} is longer than the ${String(MAX_SERVICE_NAME_LENGTH)} characters a tailnet allows, so ${formatImpRef(holder)} has no tailnet service`,
        });
      } else {
        wanted.set(service, holder);
      }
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
      services = await deps.api.listServices();
      served = await deps.serve.readServed();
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

        const target = `http://127.0.0.1:${String(deps.findPort(imp.slot))}`;

        if (!isSameEntries(served.get(service) ?? [], listServeEntries(target))) {
          await deps.serve.writeServe(service, target);
        }

        writeState(imp, { live: true });
      } catch (error) {
        writeState(imp, { live: false, error: getErrorMessage(error) });
      }
    }

    for (const service of services) {
      if (isOurs(service) && !wanted.has(service.name)) {
        await tryRemove(service.name, () => removeService(service.name, served.has(service.name)));
      }
    }

    for (const service of served.keys()) {
      if (!wanted.has(service) && !byName.has(service)) {
        await tryRemove(service, () => deps.serve.clearServe(service));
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

async function tryRemove(service: string, remove: () => Promise<void>): Promise<void> {
  try {
    await remove();
  } catch (error) {
    getImpdLogger('tailnet').warning('tailnet names: removing {service}: {error}', {
      service,
      error: getErrorMessage(error),
    });
  }
}
