import type { Fallback } from '@impz/api';
import { match } from 'ts-pattern';
import type { ExplainedCheckpoint, ExplainedMove, Explanation } from './build-explanation';

const LABEL_WIDTH = 12;

export function formatExplain(explanation: Explanation | { readonly move: ExplainedMove }): string {
  if (!('name' in explanation)) {
    return 'move'.padEnd(LABEL_WIDTH) + formatMove(explanation.move);
  }

  const fallback = explanation.fallback;

  const lines = [
    ['name', explanation.name],
    ...(explanation.project === undefined ? [] : [['project', explanation.project]]),
    ...(explanation.owner === undefined
      ? []
      : [['owner', `${explanation.owner.sub} (${explanation.owner.iss})`]]),
    ...formatLabels(explanation.labels ?? {}),
    ['state', explanation.state],
    ...(explanation.move === undefined ? [] : [['move', formatMove(explanation.move)]]),
    ['last boot', formatCause(explanation.lastBoot)],
    ...(fallback === undefined ? [] : formatFallback(fallback)),
    ...(explanation.nextBootReason === undefined
      ? []
      : [['next boot', `cold boot: ${escapeText(explanation.nextBootReason)}`]]),
    ...formatCheckpoints(explanation.checkpoints ?? []),
  ];

  return lines.map(([label = '', value = '']) => `${label.padEnd(LABEL_WIDTH)}${value}`).join('\n');
}

function formatMove(move: ExplainedMove): string {
  return match(move)
    .with(
      { kind: 'sending' },
      (one) =>
        `ticket ${one.ticketId}, phase ${one.phase}, outcome ${one.outcome}, to ${one.peer === null ? 'an unknown host' : escapeText(one.peer)}`,
    )
    .with(
      { kind: 'receiving' },
      (one) =>
        `receiving from ${one.peer === null ? 'an unknown host' : escapeText(one.peer)} (ticket ${one.ticketId})`,
    )
    .exhaustive();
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

function formatCause(boot: Explanation['lastBoot']): string {
  if (boot.restoredFrom !== undefined) {
    return match(boot.restoredFrom)
      .with('fork', () => 'restored from a memory fork, with a new identity')
      .with('template', () =>
        boot.reason === undefined
          ? 'restored from a boot template'
          : `restored from a boot template: ${escapeText(boot.reason)}`,
      )
      .exhaustive();
  }

  return match(boot.cause)
    .with('unknown', () => "not in impd's event log")
    .with('restored', () => 'restored from memory')
    .with('cold', () =>
      boot.reason === undefined ? 'cold boot' : `cold boot: ${escapeText(boot.reason)}`,
    )
    .exhaustive();
}

function formatFallback(fallback: Fallback): string[][] {
  return [
    ['fallback', fallback.reason.code],
    ...formatReasonDetail(fallback.reason),
    ['at', formatTime(fallback.atMs)],
    ['memory kept', fallback.isMemoryKept ? 'yes' : 'no'],
  ];
}

function formatReasonDetail(reason: Fallback['reason']): string[][] {
  return match(reason)
    .with({ code: 'none' }, () => [])
    .with({ code: 'incompatible' }, (one) => [
      ['part', one.part],
      ['was', escapeText(one.was)],
      ['now', escapeText(one.now)],
    ])
    .with({ code: 'load-failed' }, (one) => [
      ['detail', escapeText(one.detail)],
      ['oom kill', one.isOomKill ? 'yes' : 'no'],
    ])
    .with({ code: 'no-room' }, { code: 'wrong-guest' }, (one) => [
      ['detail', escapeText(one.detail)],
    ])
    .exhaustive();
}

// a time past the Date range prints as the number the API sent
function formatTime(atMs: number): string {
  const date = new Date(atMs);

  return Number.isNaN(date.getTime()) ? String(atMs) : date.toISOString();
}

function formatCheckpoints(checkpoints: readonly ExplainedCheckpoint[]): string[][] {
  if (checkpoints.length === 0) {
    return [];
  }

  const rows = checkpoints.map((checkpoint, index) => [
    index === 0 ? 'checkpoints' : '',
    formatCheckpoint(checkpoint),
  ]);

  return [...rows, ['destroying', formatDestroy(checkpoints)]];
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
