import type { Operation } from '@impz/api';
import { formatTable } from './format-output';

export function formatOperation(operation: Operation): string {
  const rows = [
    ['operation', operation.id],
    ['kind', operation.kind],
    ['imp', operation.impId ?? '-'],
    ['state', operation.state],
    ['created', operation.createdAt.toISOString()],
    ['ended', operation.endedAt?.toISOString() ?? '-'],
  ];

  if (operation.error !== null) {
    rows.push(['error', `${operation.error.code}: ${operation.error.message}`]);
  }

  const width = Math.max(...rows.map(([label = '']) => label.length));
  const summary = rows.map(([label = '', value = '']) => `${label.padEnd(width)}  ${value}`);

  const steps = formatTable(
    ['STEP', 'STATE', 'STARTED', 'ENDED'],
    operation.steps.map((step) => [
      step.name,
      step.state,
      step.startedAt?.toISOString() ?? '-',
      step.endedAt?.toISOString() ?? '-',
    ]),
  );

  return [...summary, '', steps].join('\n');
}
