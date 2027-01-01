import type { Activity } from '@impz/agent-protocol';
import { toSettledResult } from '@zgeoff/std';
import type { ApiPart } from '../../api/types';
import type { ImpID } from '../../core/tables/types';
import type { OpenGuest } from '../../core/uses/types';
import type { Imp } from '../../core/write-imp/imp';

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

// what one look found, and the imp as it was at the end of the look
interface Look {
  readonly imp: Imp;
  readonly seen: Seen;
}

interface ActivityDeps {
  readonly now: () => number;
  readonly listImps: () => Promise<readonly Imp[]>;
  readonly readImp: (id: ImpID) => Promise<Imp | null>;
  readonly isGuestExpected: (claim: Imp['claim']) => boolean;
  readonly isBusy: (id: string) => boolean;
  readonly observe: (id: string) => {
    readonly isFree: () => boolean;
    readonly findRepair: () => Promise<void> | null;
    readonly end: () => void;
  };

  // Opens the guest without a count, a wake or a wait. The dial is null when somebody changes the
  // imp, and when its VM is gone.
  readonly openGuest: (imp: Imp) => Promise<{
    readonly vmID: string | null;
    readonly dial: OpenGuest['dial'] | null;
    readonly isGone: boolean;
  }>;

  // the CPU time of the VM so far, which only grows
  readonly readCPUMs: (vmID: string) => Promise<number | null>;
  readonly waitForRepair: (repair: Promise<void>, remainingMs: number) => Promise<void>;
  readonly ask: (dial: OpenGuest['dial'], deadlineMs: number) => Promise<GuestReading | null>;

  // checks the imp against its VM, puts its row right, and answers the imp after that
  readonly repairImp: (id: ImpID) => Promise<Imp | null>;
  readonly forget: (id: string) => void;
  readonly followers: readonly {
    readonly name: string;
    readonly follow: (imp: Imp, seen: Seen) => void | Promise<void>;
  }[];
  readonly logError: (id: string, follower: string | null, error: unknown) => void;
}

export function createGuestActivity() {
  const last = new Map<string, { vmID: string; reading: GuestReading }>();

  const readLast = (id: string, vmID: string | null): GuestReading | null => {
    const answer = last.get(id);

    return answer?.vmID === vmID ? answer.reading : null;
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

  const createLoop = (deps: ActivityDeps) => {
    const running = new Map<string, string | null>();

    const discard = (id: string): void => {
      running.delete(id);

      forget(id);

      deps.forget(id);
    };

    const isSkipped = (imp: Imp) => imp.claim !== null || deps.isBusy(imp.id);

    const readSilence = async (
      imp: Imp,
      cpuMs: number | null,
      atMs: number,
    ): Promise<Look | null> => {
      forget(imp.id);

      const current = await deps.repairImp(imp.id);

      if (current?.state !== 'running' || current.vmID !== imp.vmID || current.vmID === null) {
        return null;
      }

      return isSkipped(current)
        ? { imp: current, seen: { kind: 'skipped' } }
        : { imp: current, seen: { kind: 'silent', cpuMs, atMs } };
    };

    const readGuest = async (imp: Imp): Promise<Look | null> => {
      const skipped: Look = { imp, seen: { kind: 'skipped' } };

      if (isSkipped(imp)) {
        return skipped;
      }

      if (imp.vmID === null) {
        return readSilence(imp, null, deps.now());
      }

      const observation = deps.observe(imp.id);
      const interrupted = () => !observation.isFree() || deps.isBusy(imp.id);

      try {
        const guest = await deps.openGuest(imp);

        if (guest.vmID !== imp.vmID) {
          return null;
        }

        if (interrupted()) {
          return skipped;
        }

        if (guest.dial === null) {
          return guest.isGone ? await readSilence(imp, null, deps.now()) : skipped;
        }

        const atMs = deps.now();

        const sample = await toSettledResult(deps.readCPUMs(imp.vmID));

        const cpuMs = sample.status === 'fulfilled' ? sample.value : null;

        if (interrupted()) {
          return skipped;
        }

        const deadlineMs = deps.now() + 1000;

        const reading = await deps.ask(guest.dial, deadlineMs);

        const repair = observation.findRepair();

        if (repair !== null) {
          const remainingMs = deadlineMs - deps.now();

          if (remainingMs <= 0) {
            return skipped;
          }

          const waited = await toSettledResult(deps.waitForRepair(repair, remainingMs));

          if (waited.status === 'rejected') {
            return skipped;
          }
        }

        if (interrupted()) {
          return skipped;
        }

        if (reading === null) {
          return await readSilence(imp, cpuMs, atMs);
        }

        const current = await deps.readImp(imp.id);

        if (current?.state !== 'running' || current.vmID !== imp.vmID) {
          return null;
        }

        if (!observation.isFree() || isSkipped(current)) {
          return { imp: current, seen: { kind: 'skipped' } };
        }

        last.set(imp.id, { vmID: imp.vmID, reading });

        return { imp: current, seen: { kind: 'answered', reading, cpuMs, atMs } };
      } finally {
        observation.end();
      }
    };

    const runGuest = async (imp: Imp): Promise<void> => {
      try {
        const look = await readGuest(imp);

        if (look === null) {
          discard(imp.id);

          return;
        }

        for (const follower of deps.followers) {
          try {
            await follower.follow(look.imp, look.seen);
          } catch (error) {
            deps.logError(imp.id, follower.name, error);
          }
        }
      } catch (error) {
        deps.logError(imp.id, null, error);
      }
    };

    const runPass = async () => {
      const all = await deps.listImps();

      const imps = all.filter((imp) => imp.state === 'running' && deps.isGuestExpected(imp.claim));

      const current = new Map<string, string | null>(imps.map((imp) => [imp.id, imp.vmID]));

      for (const [id, vmID] of running) {
        if (current.get(id) !== vmID) {
          discard(id);
        }
      }

      for (const imp of imps) {
        running.set(imp.id, imp.vmID);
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
