import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { Imp } from '../../core/write-imp/imp';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import type { StartTimer } from '../../platform/process/start-timer';
import { waitWithin } from '../../platform/process/wait-within';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { collectServiceActions, formatOwnerError } from './collect-service-actions';
import type { ServiceAction, ServiceFacts } from './collect-service-actions';
import { collectTailnetServices, formatTailnetService } from './collect-tailnet-services';
import type { TailnetSockets } from './serve-tailnet-sockets';
import type { ServedServices, ServiceServe } from './service-serve';
import type { ServicesApi, TailnetService } from './services-api';

// the tailnet policy must let tag:imp hosts serve this tag and members reach it
/* @internal */
export const SERVICE_TAG = 'tag:imp-svc';
const SERVICE_PORTS = ['tcp:80', 'tcp:443'];
const PASS_INTERVAL_MS = 600_000;
const RELEASE_LIMIT_MS = 20_000;

interface ImpChange {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

export interface TailnetNamesDeps {
  readonly prefix: string;
  readonly dataDir: string;
  readonly hostID: string;
  readonly imps: {
    readonly listImps: (which: 'shown') => Promise<readonly Imp[]>;
    readonly followImps: (which: 'shown', listener: (change: ImpChange) => void) => () => void;
  };
  readonly api: ServicesApi;
  readonly serve: ServiceServe;
  readonly sockets: TailnetSockets;

  // a serve target on a slot's port, which an impd from before the sockets wrote
  readonly isSlotTarget: (target: string) => boolean;

  // the tailnet's own; null: unknown
  readonly readSuffix: () => Promise<string | null>;
  readonly startTimer: StartTimer;

  // aborted once impd stops: a pass under way then changes nothing more
  readonly stopping: AbortSignal;
}

type NameState = { readonly live: true } | { readonly live: false; readonly error: string };

interface ImpNameState {
  readonly ref: string;
  readonly label: string;
  readonly service: string;
  readonly state: NameState;
}

type PublishAction = Extract<ServiceAction<Imp>, { readonly kind: 'publish' }>;

interface PublishFailure {
  readonly error: string;

  // whether what this host serves for the service goes too
  readonly isCleared: boolean;
}

export function createTailnetNames(deps: TailnetNamesDeps) {
  const owner = `imp host ${deps.hostID}`;
  const logger = getImpdLogger('tailnet');

  const states = new Map<string, ImpNameState>();

  // one pass or release at a time
  const turns = createSemaphore(1);

  const view: {
    suffix: string | null;

    // why the last pass could not read the services, or null
    outage: string | null;
    loggedOutage: string | null;
    nextPass: Promise<void> | null;
  } = { suffix: null, outage: null, loggedOutage: null, nextPass: null };

  const toService = (imp: Pick<Imp, 'project' | 'name'>): string =>
    formatTailnetService(deps.prefix, formatHostLabel(imp));

  const isOurs = (service: TailnetService): boolean =>
    (service.tags ?? []).includes(SERVICE_TAG) && service.comment === owner;

  const writeState = (imp: Imp, next: NameState): void => {
    // the requests that a stop cuts fail, and say nothing about the name
    if (deps.stopping.aborted) {
      return;
    }

    const ref = formatImpRef(imp);
    const service = toService(imp);
    const last = states.get(imp.id)?.state;

    if (!next.live && (last === undefined || last.live || last.error !== next.error)) {
      logger.with({ imp: ref }).warning('tailnet names: {error}', { error: next.error });
    }

    if (next.live && last?.live !== true) {
      logger.with({ imp: ref }).info('tailnet names: named {service}', { service });
    }

    states.set(imp.id, { ref, label: formatHostLabel(imp), service, state: next });
  };

  const tryCleanUp = async (service: string, remove: () => Promise<void>): Promise<void> => {
    try {
      await remove();
    } catch (error) {
      if (!deps.stopping.aborted) {
        logger.warning('tailnet names: cleaning up {service}: {error}', {
          service,
          error: getErrorMessage(error),
        });
      }
    }
  };

  // null once the name is live
  const tryPublish = async (
    action: PublishAction,
    path: string,
  ): Promise<PublishFailure | null> => {
    const service = action.service;

    // a target other than the imp's served socket must not outlive a pass that failed to replace it
    const isStale = action.stored === 'stale';

    // The imp can go, and impd can stop, during each request.
    const probeSocket = (): boolean =>
      !deps.stopping.aborted && deps.sockets.readSocketPath(action.imp.id) === path;

    const gone = `impd stopped serving the socket for ${service} while the service was written`;

    if (!probeSocket()) {
      return { error: `impd does not serve the socket for ${service} yet`, isCleared: isStale };
    }

    if (!action.isClaimed) {
      // The API has no conditional write, so a service someone makes between
      // this read and the PUT is overwritten; the read narrows that to the
      // time one request takes.
      const current = await deps.api.readService(service);

      if (current !== null && !isOurs(current)) {
        return { error: formatOwnerError(service), isCleared: action.stored !== 'none' };
      }

      if (!probeSocket()) {
        return { error: gone, isCleared: isStale };
      }

      await deps.api.writeService({
        name: service,
        comment: owner,
        ports: SERVICE_PORTS,
        tags: [SERVICE_TAG],
      });

      if (!probeSocket()) {
        return { error: gone, isCleared: isStale };
      }
    }

    if (action.stored !== 'current') {
      await deps.serve.writeServe(service, path);

      if (!probeSocket()) {
        return { error: gone, isCleared: true };
      }
    }

    return null;
  };

  const publishService = async (action: PublishAction): Promise<void> => {
    const service = action.service;
    const path = buildTailnetSocketPath(deps.dataDir, action.imp.id, service);
    let failure: PublishFailure | null;

    try {
      failure = await tryPublish(action, path);
    } catch (error) {
      failure = { error: getErrorMessage(error), isCleared: action.stored === 'stale' };
    }

    // The stop closed the socket, and the next start serves one on the same path.
    if (deps.stopping.aborted) {
      return;
    }

    if (failure === null) {
      writeState(action.imp, { live: true });

      return;
    }

    if (failure.isCleared) {
      await tryCleanUp(service, () => deps.serve.clearServe(service));
    }

    writeState(action.imp, { live: false, error: failure.error });
  };

  const removeService = async (service: string, isServed: boolean): Promise<void> => {
    // another host can have taken it since the pass listed the services
    const current = await deps.api.readService(service);

    // last, because an imp can take the name during the request
    const imps = await deps.imps.listImps('shown');

    if (deps.stopping.aborted || imps.some((imp) => toService(imp) === service)) {
      return;
    }

    if (isServed) {
      await deps.serve.clearServe(service);
    }

    if (current === null || !isOurs(current)) {
      return;
    }

    await deps.api.removeService(service);

    logger.info('tailnet names: removed {service}, which no imp has', { service });
  };

  const readListed = async (): Promise<ServiceFacts<Imp>['listed']> => {
    if (view.suffix === null) {
      return {
        ok: false,
        error: 'tailscaled gives no name for the tailnet: check `tailscale status` on the host',
      };
    }

    try {
      return { ok: true, services: await deps.api.listServices() };
    } catch (error) {
      return { ok: false, error: getErrorMessage(error) };
    }
  };

  // The warnings of the imps say it too, so this one is for a host with no imp to name.
  const writeOutage = (error: string | null, wantedCount: number): void => {
    view.outage = error;

    if (error === null) {
      view.loggedOutage = null;
    } else if (wantedCount === 0 && error !== view.loggedOutage && !deps.stopping.aborted) {
      view.loggedOutage = error;

      logger.warning('tailnet names: no name can be removed now: {error}', { error });
    }
  };

  const runPass = async (): Promise<void> => {
    if (deps.stopping.aborted) {
      return;
    }

    const current = await deps.imps.listImps('shown');

    // the sockets come first, so tailscaled being down holds up none of them
    await deps.sockets.syncSockets(current);

    view.suffix = await deps.readSuffix();

    const imps = await deps.imps.listImps('shown');

    const collected = collectTailnetServices(imps, deps.prefix);

    for (const refusal of collected.refused) {
      writeState(refusal.imp, { live: false, error: refusal.error });
    }

    const present = new Set<string>(imps.map((imp) => imp.id));

    for (const id of states.keys()) {
      if (!present.has(id)) {
        states.delete(id);
      }
    }

    let served: ServedServices;

    try {
      served = await deps.serve.readServed();
    } catch (error) {
      const outage = getErrorMessage(error);

      writeOutage(outage, collected.wanted.size);

      for (const imp of collected.wanted.values()) {
        writeState(imp, { live: false, error: outage });
      }

      return;
    }

    const listed = await readListed();

    const listError = listed.ok ? null : listed.error;

    writeOutage(listError, collected.wanted.size);

    const actions = collectServiceActions({
      dataDir: deps.dataDir,
      served,
      wanted: collected.wanted,
      kept: collected.kept,
      listed,
      isOwned: isOurs,
      isClaimed: (service) => isOurs(service) && isSameEntries(service.ports ?? [], SERVICE_PORTS),
      isSlotTarget: deps.isSlotTarget,
    });

    for (const action of actions) {
      if (deps.stopping.aborted) {
        return;
      }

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

  const tryPass = async (): Promise<void> => {
    try {
      await runPass();
    } catch (error) {
      if (!deps.stopping.aborted) {
        logger.warning('tailnet names: the pass failed: {error}', {
          error: getErrorMessage(error),
        });
      }
    }
  };

  // Changes that come while a pass waits for its turn share it: it reads the imps after them.
  const requestPass = (): void => {
    view.nextPass ??= turns.run(async () => {
      // An idle queue calls this before it returns, so the line above has stored no promise yet.
      await Promise.resolve();

      view.nextPass = null;

      await tryPass();
    });

    ignoreRejection(view.nextPass, 'the pass logs its own failure');
  };

  const followChange = (change: ImpChange): void => {
    const before = change.before;
    const after = change.after;
    const isRenamed = before !== null && after !== null && toService(before) !== toService(after);

    // At once, and not in the pass: an imp that leaves its name and comes back before the pass
    // would keep the connections that were made through the old one.
    if (before !== null && (after === null || isRenamed)) {
      ignoreRejection(deps.sockets.closeSocket(before.id), 'the sockets log their own failures');
    }

    const isClaimEnded = (before?.claim ?? null) !== null && after?.claim === null;

    if (before === null || after === null || isRenamed || isClaimEnded) {
      requestPass();
    }
  };

  // Returns why the name may still be there, or null.
  const releaseService = async (service: string | undefined): Promise<string | null> => {
    // after a restart, or once a pass has seen the imp go, only the tailnet knows the name
    if (service === undefined) {
      await runPass();

      return view.outage;
    }

    const served = await deps.serve.readServed();

    await removeService(service, served.has(service));

    return null;
  };

  return {
    name: 'tailnet-names',
    hostSection: 'tailnetNames',

    // not awaited, so an outage of tailscaled or of Tailscale's API never holds up the start
    open: () => {
      const unfollow = deps.imps.followImps('shown', followChange);

      requestPass();

      return Promise.resolve(async () => {
        unfollow();

        // the pass or the release under way ends first
        const lastTurn = turns.run(async () => {
          await Promise.resolve();
        });

        await Promise.all([deps.sockets.stopSockets(), lastTurn]);
      });
    },
    loops: [{ name: 'pass', everyMs: PASS_INTERVAL_MS, run: () => turns.run(runPass) }],
    readHostInfo: () => {
      const failed: { imp: string; service: string; error: string }[] = [];
      let live = 0;

      for (const named of states.values()) {
        if (named.state.live) {
          live += 1;
        } else {
          failed.push({ imp: named.ref, service: named.service, error: named.state.error });
        }
      }

      return Promise.resolve({ live, failed });
    },

    // null until a pass has published the imp's current host label: the last published name can be
    // one that the imp left, and no longer answers
    readUrl: (
      imp: Readonly<{ id: string; project: string | null; name: string }>,
    ): string | null => {
      const named = states.get(imp.id);

      return named?.state.live === true &&
        named.label === formatHostLabel(imp) &&
        view.suffix !== null
        ? `https://${deps.prefix}${named.label}.${view.suffix}`
        : null;
    },

    // For whoever hands an imp to another host, after the commit that hides it. It never refuses:
    // what it leaves behind, the next pass removes.
    releaseName: async (id: string): Promise<void> => {
      const named = states.get(id);

      const warnKept = (error: string): void => {
        logger.warning('tailnet names: {imp} is handed over with its name not released: {error}', {
          imp: named?.ref ?? id,
          error,
        });
      };

      const work = async (): Promise<void> => {
        try {
          const error = await turns.run(() => releaseService(named?.service));

          if (error !== null) {
            warnKept(error);
          }
        } catch (error) {
          warnKept(getErrorMessage(error));
        }
      };

      const isDone = await waitWithin(work(), RELEASE_LIMIT_MS, deps.startTimer);

      if (!isDone) {
        logger.warning('tailnet names: {imp} is handed over before its name was released', {
          imp: named?.ref ?? id,
        });
      }
    },
  } as const;
}

function isSameEntries(have: readonly string[], want: readonly string[]): boolean {
  return have.length === want.length && want.every((entry) => have.includes(entry));
}
