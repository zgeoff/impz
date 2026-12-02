import type { Fallback, Imp } from '@impz/api';
import { match } from 'ts-pattern';
import { explainImp } from './explain-imp';
import type { Explanation } from './explain-imp';

export function formatExplain(imp: Imp): string {
  const explanation = explainImp(imp);
  const boot = explanation.boot;
  const fallback = explanation.fallback;

  const lines = [
    ['name', explanation.name],
    ['state', explanation.state],
    [`${boot.when} boot`, formatCause(boot)],
    ...(fallback === undefined ? [] : formatFallback(fallback)),
  ];

  return lines.map(([label = '', value = '']) => `${label.padEnd(12)}${value}`).join('\n');
}

function formatCause(boot: Explanation['boot']): string {
  if (boot.cause === 'unknown') {
    return 'not known while the imp is neither running nor sleeping';
  }

  if (boot.cause === 'restored') {
    return 'restored from memory';
  }

  return `cold boot: ${boot.reason ?? 'no reason recorded'}`;
}

function formatFallback(fallback: Fallback): string[][] {
  const reason = fallback.reason;

  return [
    ['fallback', reason.code],
    ...formatReasonDetail(reason),
    ['at', new Date(fallback.atMs).toISOString()],
    ['memory kept', fallback.isMemoryKept ? 'yes' : 'no'],
  ];
}

function formatReasonDetail(reason: Fallback['reason']): string[][] {
  return match(reason)
    .with({ code: 'none' }, () => [])
    .with({ code: 'incompatible' }, (one) => [
      ['part', one.part],
      ['was', one.was],
      ['now', one.now],
    ])
    .with({ code: 'load-failed' }, (one) => [
      ['detail', one.detail],
      ['oom kill', one.isOomKill ? 'yes' : 'no'],
    ])
    .with({ code: 'no-room' }, { code: 'wrong-guest' }, (one) => [['detail', one.detail]])
    .exhaustive();
}
