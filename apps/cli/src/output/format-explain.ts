import { match } from 'ts-pattern';
import type { ExplainedMove } from './build-explained-move';
import type { ExplainedCheckpoint, Explanation } from './build-explanation';

const LABEL_WIDTH = 12;

export function formatExplain(explanation: Explanation | { readonly move: ExplainedMove }): string {
  if (!('name' in explanation)) {
    return 'move'.padEnd(LABEL_WIDTH) + formatMove(explanation.move);
  }

  const awake = explanation.awake;
  const claimed = explanation.claimed;
  const parked = explanation.parked;

  const lines = [
    ['name', explanation.name],
    ...(explanation.project === undefined ? [] : [['project', explanation.project]]),
    ...(explanation.owner === undefined
      ? []
      : [['owner', `${explanation.owner.sub} (${explanation.owner.iss})`]]),
    ...formatLabels(explanation.labels ?? {}),
    ['state', explanation.state],
    ...(awake === null ? [] : [['awake', escapeText(awake.message)]]),
    ...(claimed === null ? [] : [['claimed', escapeText(claimed.message)]]),
    ...(parked === null
      ? []
      : [['parked', `${escapeText(parked.why)} (operation ${parked.operationID})`]]),
    ...(explanation.move === undefined ? [] : [['move', formatMove(explanation.move)]]),
    ...(explanation.coldBootReason === undefined
      ? []
      : [['last boot', `cold boot: ${escapeText(explanation.coldBootReason)}`]]),
    ...formatRows(
      'cold boots',
      explanation.lastColdBoots.map((boot) => formatColdBoot(boot)),
    ),
    ...formatRows(
      'next boot',
      explanation.nextBootIsCold.map((reason) => `cold boot: ${escapeText(reason)}`),
    ),
    ...formatCheckpoints(explanation.checkpoints ?? []),
  ];

  return lines.map(([label = '', value = '']) => `${label.padEnd(LABEL_WIDTH)}${value}`).join('\n');
}

function formatMove(move: ExplainedMove): string {
  const direction = match(move.kind)
    .with('sending', () => 'to')
    .with('receiving', () => 'from')
    .exhaustive();

  const why = move.why === undefined ? '' : `: ${escapeText(move.why)}`;

  return `${move.kind} ${direction} ${escapeText(move.peer)}, ${move.phase}${why} (ticket ${move.ticketId})`;
}

// a free-text value stays on its own line
function escapeText(value: string): string {
  return value.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;

    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

function formatLabels(labels: Readonly<Record<string, string>>): string[][] {
  const text = Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');

  return text === '' ? [] : [['labels', text]];
}

// the label stands beside the first line only
function formatRows(label: string, values: readonly string[]): string[][] {
  return values.map((value, index) => [index === 0 ? label : '', value]);
}

function formatColdBoot(boot: Explanation['lastColdBoots'][number]): string {
  const why = match(boot.cause)
    .with('start', () => 'a start')
    .with('wake_fallback', () => "a wake that couldn't use its memory")
    .with('watchdog', () => 'the watchdog restarted it')
    .with('restore', () => 'a start from a checkpoint')
    .with('recovery', () => 'a start after it stopped by itself')
    .with('unknown', () => 'cause not recorded')
    .exhaustive();

  return `${boot.at}, ${why}`;
}

function formatCheckpoints(checkpoints: readonly ExplainedCheckpoint[]): string[][] {
  if (checkpoints.length === 0) {
    return [];
  }

  return [
    ...formatRows(
      'checkpoints',
      checkpoints.map((checkpoint) => formatCheckpoint(checkpoint)),
    ),
    ['destroying', formatDestroy(checkpoints)],
  ];
}

function formatCheckpoint(checkpoint: Readonly<ExplainedCheckpoint>): string {
  const label = checkpoint.label === undefined ? '' : ` (${escapeText(checkpoint.label)})`;
  const pin = checkpoint.isPinned ? 'pinned' : 'not pinned';

  return `${checkpoint.id}${label}, ${pin}, ${checkpoint.digest ?? 'sealing'}`;
}

// what destroying the imp takes with it, and what it leaves for the host operator
function formatDestroy(checkpoints: readonly ExplainedCheckpoint[]): string {
  const deleted = checkpoints.filter((checkpoint) => !checkpoint.isPinned);
  const kept = checkpoints.filter((checkpoint) => checkpoint.isPinned);
  const deletes = ['the disk', ...deleted.map((checkpoint) => checkpoint.id)];

  const keeps =
    kept.length === 0 ? 'no checkpoint' : kept.map((checkpoint) => checkpoint.id).join(', ');

  return `deletes ${deletes.join(', ')}; keeps ${keeps}`;
}
