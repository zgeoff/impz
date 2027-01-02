import type { Fit } from '@impz/api';
import type { MemoryFit, RamUsage } from '../host-memory/types';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { CheckFit, FitAsk } from './types';
import { withRefusal } from './with-refusal';

export interface FitReaderDeps {
  readonly budgetMib: number;
  readonly readMemoryUse: () => Promise<RamUsage>;

  // throws what a grant would refuse with
  readonly readMemoryFit: (ask: FitAsk) => Promise<MemoryFit>;
  readonly readDiskStatus: () => Promise<{
    readonly availableBytes: number;
    readonly pendingBytes: number;
    readonly reserveBytes: number;
  }>;
}

interface FitQuestion {
  readonly ask: FitAsk;

  // Why the caller may not make this imp. What the checks answer can name another imp or a
  // template, so this caller hears the denial alone.
  readonly denied: Refused | null;
  readonly checks: readonly CheckFit[];

  // cut what a rule answers or throws to what this caller may see, as a create's own answer is
  readonly showRefusal: (refused: Refused) => Refused;
  readonly showError: (error: unknown) => unknown;
}

export function createFitReader(deps: FitReaderDeps): (question: FitQuestion) => Promise<Fit> {
  return async (question) => {
    const answers =
      question.denied === null ? await readAnswers(deps, question) : [question.denied];

    const [use, disk] = await Promise.all([deps.readMemoryUse(), deps.readDiskStatus()]);

    const reasons = answers.filter((answer) => isRefused(answer));

    return {
      fits: reasons.length === 0,
      reasons: reasons.map((refused) => toReason(question.showRefusal(refused))),
      sleepsOthers: answers.includes('after-sleep'),
      freeMemoryMib:
        deps.budgetMib - use.usedMib - use.reservedMib - use.headroomMib - use.priorityKeptMib,
      freeDiskBytes: Math.max(0, disk.availableBytes - disk.pendingBytes - disk.reserveBytes),
    };
  };
}

// in the order that a create runs the rules, which asks for memory last
function readAnswers(
  deps: Pick<FitReaderDeps, 'readMemoryFit'>,
  question: FitQuestion,
): Promise<(MemoryFit | Refused | null)[]> {
  return Promise.all([
    ...question.checks.map((check) => check(question.ask)),
    withRefusal(() => deps.readMemoryFit(question.ask), question.showError),
  ]);
}

function toReason(refused: Refused): Fit['reasons'][number] {
  return {
    code: refused.code,
    message: refused.message,
    ...(refused.data !== undefined && { data: refused.data }),
  };
}
