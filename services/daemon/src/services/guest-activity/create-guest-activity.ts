import type { Activity } from '@impz/agent-protocol';
import { toSettledResult } from '@zgeoff/std';
import type { ApiPart } from '../../api/types';

interface Guest {
  readonly id: string;
  readonly vmId: string | null;
  readonly state: string;
  readonly claim?: { readonly isHidden: boolean; readonly ownerMay: string } | undefined;
}

interface GuestReading {
  readonly tcpConnections: number;
  readonly sessions: Readonly<Activity['sessions']>;
  readonly hasSessionList?: false;
  readonly inner: {
    readonly up: boolean;
    readonly restarts: number;
    readonly lastError?: string;
  } | null;
}

type Seen =
  | {
      readonly kind: 'answered';
      readonly reading: GuestReading;
      readonly cpuMs: number | null;
      readonly atMs: number;
    }
  | { readonly kind: 'silent'; readonly cpuMs: number | null; readonly atMs: number }
  | { readonly kind: 'skipped' };

interface ActivityDeps<T extends Guest, Dial> {
  readonly now: () => number;
  readonly listImps: () => Promise<readonly T[]>;
  readonly isBusy: (id: string) => boolean;
  readonly observe: (id: string) => {
    readonly isFree: () => boolean;
    readonly findRepair: () => Promise<void> | null;
    readonly end: () => void;
  };
  readonly openGuest: (
    imp: T,
  ) => Promise<{ readonly imp: T; readonly dial: Dial | null; readonly isGone?: boolean }>;
  readonly readCpuMs: (imp: T) => Promise<number | null>;
  readonly waitForRepair: (repair: Promise<void>, remainingMs: number) => Promise<void>;
  readonly ask: (dial: Dial, deadlineMs: number) => Promise<GuestReading | null>;
  readonly readCurrent: (id: string) => Promise<T | undefined>;
  readonly repairImp: (id: string) => Promise<T | null>;
  readonly forget: (id: string) => void;
  readonly followers: readonly {
    readonly name: string;
    readonly follow: (imp: T, seen: Seen) => void | Promise<void>;
  }[];
  readonly logError: (id: string, follower: string | null, error: unknown) => void;
}

export function createGuestActivity() {
  const last = new Map<string, { vmId: string; reading: GuestReading }>();

  const readLast = (id: string, vmId: string | null): GuestReading | null => {
    const answer = last.get(id);

    return answer?.vmId === vmId ? answer.reading : null;
  };

  const impFields: NonNullable<ApiPart['impFields']> = {
    names: ['inner'],
    present: (imp) => {
      const inner = imp.state === 'running' ? (readLast(imp.id, imp.vmID)?.inner ?? null) : null;

      return inner === null ? {} : { inner };
    },
  };

  const forget = (id: string): void => {
    last.delete(id);
  };

  const createLoop = <T extends Guest, Dial>(deps: ActivityDeps<T, Dial>) => {
    const running = new Map<string, string | null>();

    const discard = (id: string): void => {
      running.delete(id);

      forget(id);

      deps.forget(id);
    };

    const isSkipped = (imp: T) => imp.claim !== undefined || deps.isBusy(imp.id);

    const readSilence = async (
      imp: T,
      cpuMs: number | null,
      atMs: number,
    ): Promise<Seen | null> => {
      forget(imp.id);

      const current = await deps.repairImp(imp.id);

      if (current?.state !== 'running' || current.vmId !== imp.vmId || current.vmId === null) {
        return null;
      }

      return isSkipped(current) ? { kind: 'skipped' } : { kind: 'silent', cpuMs, atMs };
    };

    const readGuest = async (imp: T): Promise<Seen | null> => {
      if (isSkipped(imp)) {
        return { kind: 'skipped' };
      }

      if (imp.vmId === null) {
        return readSilence(imp, null, deps.now());
      }

      const observation = deps.observe(imp.id);
      const interrupted = () => !observation.isFree() || deps.isBusy(imp.id);

      try {
        const guest = await deps.openGuest(imp);

        if (guest.imp.vmId !== imp.vmId || guest.imp.state !== 'running') {
          return null;
        }

        if (isSkipped(guest.imp) || !observation.isFree()) {
          return { kind: 'skipped' };
        }

        if (guest.dial === null) {
          return guest.isGone === true
            ? await readSilence(imp, null, deps.now())
            : { kind: 'skipped' };
        }

        const atMs = deps.now();

        const sample = await toSettledResult(deps.readCpuMs(imp));

        const cpuMs = sample.status === 'fulfilled' ? sample.value : null;

        if (interrupted()) {
          return { kind: 'skipped' };
        }

        const deadlineMs = deps.now() + 1000;

        const reading = await deps.ask(guest.dial, deadlineMs);

        const repair = observation.findRepair();

        if (repair !== null) {
          const remainingMs = deadlineMs - deps.now();

          if (remainingMs <= 0) {
            return { kind: 'skipped' };
          }

          const waited = await toSettledResult(deps.waitForRepair(repair, remainingMs));

          if (waited.status === 'rejected') {
            return { kind: 'skipped' };
          }
        }

        if (interrupted()) {
          return { kind: 'skipped' };
        }

        if (reading === null) {
          return await readSilence(imp, cpuMs, atMs);
        }

        const current = await deps.readCurrent(imp.id);

        if (current?.state !== 'running' || current.vmId !== imp.vmId) {
          return null;
        }

        if (!observation.isFree() || isSkipped(current)) {
          return { kind: 'skipped' };
        }

        last.set(imp.id, { vmId: imp.vmId, reading });

        return { kind: 'answered', reading, cpuMs, atMs };
      } finally {
        observation.end();
      }
    };

    const runGuest = async (imp: T): Promise<void> => {
      try {
        const seen = await readGuest(imp);

        if (seen === null) {
          discard(imp.id);

          return;
        }

        for (const follower of deps.followers) {
          try {
            await follower.follow(imp, seen);
          } catch (error) {
            deps.logError(imp.id, follower.name, error);
          }
        }
      } catch (error) {
        deps.logError(imp.id, null, error);
      }
    };

    const runPass = async () => {
      const rows = await deps.listImps();

      const imps = rows.filter(
        (imp) =>
          imp.state === 'running' && (imp.claim?.isHidden !== true || imp.claim.ownerMay === 'run'),
      );

      const current = new Map(imps.map((imp) => [imp.id, imp.vmId]));

      for (const [id, vmId] of running) {
        if (current.get(id) !== vmId) {
          discard(id);
        }
      }

      for (const imp of imps) {
        running.set(imp.id, imp.vmId);
      }

      await Promise.all(imps.map((imp) => runGuest(imp)));
    };

    let pass: Promise<void> | null = null;

    return {
      runCheck: async () => {
        if (pass !== null) {
          await pass;

          return;
        }

        pass = runPass();

        try {
          await pass;
        } finally {
          pass = null;
        }
      },
    };
  };

  return { name: 'guest-activity' as const, impFields, createLoop, readLast, forget };
}
