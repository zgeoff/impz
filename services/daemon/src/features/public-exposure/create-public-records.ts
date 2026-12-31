import { formatHostLabel } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Imp } from '../../core/write-imp/imp';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { buildPublicOwner } from './build-public-owner';
import type { PublicDns } from './types';

export const RECORDS_INTERVAL_MS = 600_000;

interface PublicRecordsDeps {
  readonly dns: PublicDns;
  readonly domain: string;

  // null: no imp is served, so the pass only removes what impd made before
  readonly address: string | null;
  readonly listPublicImps: () => Promise<readonly Imp[]>;
  readonly nowMs: () => number;

  // aborted once impd stops: a pass under way then changes nothing more
  readonly stopping: AbortSignal;
}

// Keeps one DNS record per public imp, which points at the host's public address.
export function createPublicRecords(deps: PublicRecordsDeps) {
  const logger = getImpdLogger('public');
  const owner = buildPublicOwner(deps.domain);

  // one pass at a time
  const turns = createSemaphore(1);

  const view: {
    // what the last pass wanted each name to point at, and the names whose record it saw or wrote
    wanted: ReadonlyMap<string, string>;
    live: ReadonlySet<string>;

    // the names whose record the last pass couldn't change, and why
    failures: ReadonlyMap<string, string>;

    // why the last pass failed, or null
    error: string | null;
    loggedError: string | null;

    // a pass is reading the imps, so what it wants isn't known yet
    isReading: boolean;

    // the passes that wait or run
    passes: number;
    nextAtMs: number;
    nextPass: Promise<void> | null;
  } = {
    wanted: new Map(),
    live: new Set(),
    failures: new Map(),
    error: null,
    loggedError: null,
    isReading: false,
    passes: 0,
    nextAtMs: deps.nowMs() + RECORDS_INTERVAL_MS,
    nextPass: null,
  };

  const toName = (imp: Pick<Imp, 'name' | 'project'>): string =>
    `${formatHostLabel(imp)}.${deps.domain}`;

  const listWanted = async (): Promise<ReadonlyMap<string, string>> => {
    const address = deps.address;

    if (address === null) {
      return new Map();
    }

    const imps = await deps.listPublicImps();

    return new Map(imps.map((imp) => [toName(imp), address]));
  };

  const writeName = async (name: string, address: string): Promise<void> => {
    await deps.dns.setA(name, address, owner);

    logger.info('{name} points at {address} (public)', { name, address });
  };

  const removeName = async (name: string): Promise<void> => {
    await deps.dns.removeA(name, owner);

    logger.info('removed {name} (no longer public)', { name });
  };

  const runPass = async (): Promise<void> => {
    const failures = new Map<string, string>();

    view.failures = failures;
    view.isReading = true;

    let wanted: ReadonlyMap<string, string>;

    try {
      wanted = await listWanted();

      view.wanted = wanted;
    } finally {
      view.isReading = false;
    }

    const present = await deps.dns.listA(deps.domain, owner);

    const live = new Set<string>();

    // one record that fails holds up no other
    const tryChange = async (name: string, change: () => Promise<void>): Promise<boolean> => {
      if (deps.stopping.aborted) {
        return false;
      }

      try {
        await change();

        return true;
      } catch (error) {
        failures.set(name, getErrorMessage(error));

        return false;
      }
    };

    for (const [name, address] of wanted) {
      if (present.get(name) === address) {
        live.add(name);
        continue;
      }

      const isWritten = await tryChange(name, () => writeName(name, address));

      if (isWritten) {
        live.add(name);
      }
    }

    view.live = live;

    for (const name of present.keys()) {
      const label = name.slice(0, -(deps.domain.length + 1));

      if (!label.includes('.') && !wanted.has(name)) {
        await tryChange(name, () => removeName(name));
      }
    }

    if (failures.size > 0) {
      throw new Error([...new Set(failures.values())].join('; '));
    }
  };

  const tryPass = async (): Promise<void> => {
    if (deps.stopping.aborted) {
      return;
    }

    try {
      await runPass();

      view.error = null;
      view.loggedError = null;
    } catch (error) {
      const message = getErrorMessage(error);

      view.error = message;

      if (message !== view.loggedError && !deps.stopping.aborted) {
        view.loggedError = message;

        logger.warning('public records: {error}', { error: message });
      }
    }
  };

  const runInTurn = async (pass: () => Promise<void>): Promise<void> => {
    view.passes += 1;

    try {
      await turns.run(pass);
    } finally {
      view.passes -= 1;
    }
  };

  return {
    // Resolves after a pass that read the imps after this call. Calls that come while a pass waits
    // for its turn share it. It never rejects: the pass keeps its error.
    syncRecords: (): Promise<void> => {
      view.nextPass ??= runInTurn(async () => {
        // An idle queue calls this before it returns, so the line above has stored no promise yet.
        await Promise.resolve();

        view.nextPass = null;

        await tryPass();
      });

      return view.nextPass;
    },
    runScheduledPass: async (): Promise<void> => {
      await runInTurn(tryPass);

      view.nextAtMs = deps.nowMs() + RECORDS_INTERVAL_MS;
    },

    // resolves once the pass under way has ended
    waitForPass: (): Promise<void> => turns.run(() => Promise.resolve()),

    // whether a pass may have wanted a record for the name the imp has here
    canHaveRecord: (imp: Pick<Imp, 'name' | 'project'>): boolean =>
      view.isReading || view.wanted.has(toName(imp)),

    // why the public address of the imp may not resolve yet, or null
    findWarning: (imp: Pick<Imp, 'name' | 'project'>): string | null => {
      const name = toName(imp);

      if (deps.address === null || view.live.has(name)) {
        return null;
      }

      if (view.passes > 0) {
        return `the DNS record for ${name} is not written yet: impd is writing it now`;
      }

      const error = view.failures.get(name) ?? view.error;
      const reason = error === null ? '' : ` (${error})`;

      return `the DNS record for ${name} is not written yet${reason}; impd tries again every 10 minutes`;
    },
    readState: () => ({
      live: view.live.size,
      error: view.error,
      nextAt: new Date(view.nextAtMs),
    }),
  };
}
