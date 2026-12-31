import { formatImpRef } from '@impz/api';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { CheckpointRecord } from './checkpoint-record';
import type { CheckpointLimits, HeldFacts } from './types';

export const CHECKPOINT_ID_PREFIX = 'cp-';

// The label under which artifacts keep an imp's sleeping memory, in the same scope
const SLEEP_LABEL = 'sleep';

type ExistingCheckpoint = Pick<CheckpointRecord, 'id' | 'label' | 'diskBytes'>;

// Why the imp can't get one more checkpoint, or null. `existing` holds the newest first.
export function pickCheckpointRefusal(
  imp: Pick<HeldFacts, 'name' | 'project' | 'diskBytes'>,
  label: string | undefined,
  existing: readonly ExistingCheckpoint[],
  limits: CheckpointLimits,
): Refused | null {
  if (label === SLEEP_LABEL) {
    return buildRefused('BAD_REQUEST', `a label must not be ${SLEEP_LABEL}`);
  }

  if (label?.startsWith(CHECKPOINT_ID_PREFIX) === true) {
    return buildRefused('BAD_REQUEST', `a label must not start with ${CHECKPOINT_ID_PREFIX}`);
  }

  const taken =
    label === undefined ? undefined : existing.find((checkpoint) => checkpoint.label === label);

  if (label !== undefined && taken !== undefined) {
    return buildRefused('CONFLICT', `checkpoint ${label} already exists: it is ${taken.id}`, {
      kind: 'checkpoint',
      name: label,
      checkpointID: taken.id,
    });
  }

  const used = existing.reduce((sum, checkpoint) => sum + checkpoint.diskBytes, 0);

  if (limits.maxCount > 0 && existing.length + 1 > limits.maxCount) {
    const data = { budget: 'count', limit: limits.maxCount, used: existing.length, requested: 1 };

    return buildBudgetRefusal(
      `${formatImpRef(imp)} has ${String(data.used)} of ${String(data.limit)} checkpoints`,
      'IMP_CHECKPOINT_MAX_COUNT',
      existing.at(-1),
      data,
    );
  }

  if (limits.maxBytes > 0 && used + imp.diskBytes > limits.maxBytes) {
    const data = { budget: 'bytes', limit: limits.maxBytes, used, requested: imp.diskBytes };

    return buildBudgetRefusal(
      `${formatImpRef(imp)} uses ${String(data.used)} of ${String(data.limit)} checkpoint bytes, and its disk needs ${String(data.requested)}`,
      'IMP_CHECKPOINT_MAX_BYTES',
      existing.at(-1),
      data,
    );
  }

  return null;
}

function buildBudgetRefusal(
  why: string,
  setting: string,
  oldest: ExistingCheckpoint | undefined,
  data: Readonly<Record<string, string | number>>,
): Refused {
  const raise = `raise ${setting}`;

  const message =
    oldest === undefined
      ? `${why}; ${raise}`
      : `${why}; remove one first, such as the oldest, ${formatCheckpoint(oldest)}, or ${raise}`;

  return buildRefused('CHECKPOINT_BUDGET_EXCEEDED', message, data);
}

function formatCheckpoint(checkpoint: ExistingCheckpoint): string {
  return checkpoint.label === null ? checkpoint.id : `${checkpoint.label} (${checkpoint.id})`;
}
