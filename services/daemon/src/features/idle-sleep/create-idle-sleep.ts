import { match } from 'ts-pattern';
import type { ApiPart } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { findAwakeWord } from './find-awake-word';
import type { IdleSleepDeps, Look, SeenImp } from './types';

interface Observation {
  readonly vmID: string;
  readonly atMs: number;
  readonly cpuMs: number | null;

  // why it stayed awake: a word for a use, a refused sleep, or null while it was only recently used
  readonly last: string | Refused | null;
}

export function createIdleSleep(deps: IdleSleepDeps) {
  const observations = new Map<string, Observation>();

  const idleTimeoutS = deps.settings.idleTimeoutS;
  const busyCpuPercent = deps.settings.idleCpuPercent;

  const follow = async (imp: SeenImp, look: Look): Promise<void> => {
    if (look.kind === 'skipped' || imp.vmID === null) {
      return;
    }

    const atMs = look.atMs;
    const cpuMs = look.cpuMs;
    const cpuPercent = compareCpu(observations.get(imp.id), { vmID: imp.vmID, atMs, cpuMs });

    const tcpConnections = match(look)
      .with({ kind: 'answered' }, (answered) => answered.reading.tcpConnections)
      .with({ kind: 'silent' }, () => 0)
      .exhaustive();

    const word = findAwakeWord(imp, { atMs, tcpConnections, cpuPercent }, busyCpuPercent);
    const observed = { vmID: imp.vmID, atMs, cpuMs, last: word };

    observations.set(imp.id, observed);

    if (word !== null) {
      await deps.transact((trx) =>
        deps.imps.writeImp(trx, { id: imp.id, by: 'impd' }, { lastActiveAtMs: atMs }),
      );

      return;
    }

    const lastUseMs = Math.max(imp.lastActiveAtMs, imp.lastRequestAtMs ?? 0);
    const quietMs = atMs - lastUseMs;

    if (quietMs < idleTimeoutS * 1000) {
      return;
    }

    const cpu = cpuPercent === null ? '?' : cpuPercent.toFixed(1);
    const why = `idle ${String(Math.round(quietMs / 1000))}s, cpu ${cpu}%`;

    const refusal = await deps.trySleep({ id: imp.id, lastUseMs, why });

    if (refusal !== null && observations.get(imp.id) === observed) {
      observations.set(imp.id, { ...observed, last: refusal });
    }
  };

  const explainAwake: NonNullable<ApiPart['explainAwake']> = (imp) => {
    if (imp.state !== 'running') {
      return Promise.resolve(null);
    }

    const seen = observations.get(imp.id);
    const last = seen?.vmID === imp.vmID ? seen.last : null;
    const reason = deps.readParked(imp.id) ?? last;

    if (isRefused(reason)) {
      return Promise.resolve({ because: reason.code, message: reason.message });
    }

    return Promise.resolve({
      because: reason ?? 'recent',
      message: describeUse(reason, deps.settings),
    });
  };

  return {
    name: 'idle-sleep' as const,
    explainAwake,
    follow,
    forget: (id: string) => {
      observations.delete(id);
    },
  };
}

// Percent of one core since the last look at the same VM. Null when there is nothing to compare.
function compareCpu(
  previous: Observation | undefined,
  now: Pick<Observation, 'vmID' | 'atMs' | 'cpuMs'>,
): number | null {
  if (
    previous?.vmID !== now.vmID ||
    previous.cpuMs === null ||
    now.cpuMs === null ||
    now.atMs <= previous.atMs
  ) {
    return null;
  }

  return ((now.cpuMs - previous.cpuMs) / (now.atMs - previous.atMs)) * 100;
}

function describeUse(word: string | null, settings: IdleSleepDeps['settings']): string {
  const idleS = String(settings.idleTimeoutS);

  if (word === null) {
    return `It was in use a short time ago. It sleeps after ${idleS} seconds without use.`;
  }

  if (word === 'hold') {
    return 'A lease or a hold keeps it awake. It can sleep when the last one ends.';
  }

  if (word === 'tcp') {
    return 'The guest has a TCP connection open.';
  }

  if (word === 'cpu') {
    return `The guest used more than ${String(settings.idleCpuPercent)}% of one core.`;
  }

  return `A connection through impd is open, counted as ${word}.`;
}
