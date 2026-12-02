import type { Fallback } from '@impz/api';
import { match } from 'ts-pattern';
import type { Explanation } from './build-explanation';

const LABEL_WIDTH = 12;

export function formatExplain(explanation: Explanation): string {
  const fallback = explanation.fallback;

  const lines = [
    ['name', explanation.name],
    ['state', explanation.state],
    ['last boot', formatCause(explanation.lastBoot)],
    ...(fallback === undefined ? [] : formatFallback(fallback)),
    ...(explanation.nextBootReason === undefined
      ? []
      : [['next boot', `cold boot: ${escapeText(explanation.nextBootReason)}`]]),
  ];

  return lines.map(([label = '', value = '']) => `${label.padEnd(LABEL_WIDTH)}${value}`).join('\n');
}

function formatCause(boot: Explanation['lastBoot']): string {
  return match(boot.cause)
    .with('unknown', () => "not in impd's event log")
    .with('restored', () => 'restored from memory')
    .with('cold', () =>
      boot.reason === undefined ? 'cold boot' : `cold boot: ${escapeText(boot.reason)}`,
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
