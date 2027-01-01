import { expect, test } from 'bun:test';
import { collectHostLabels } from './collect-host-labels';

test('it gives the label of the imp, then of each service by its name', () => {
  const labels = collectHostLabels({
    project: 'shop',
    name: 'web',
    servicePorts: { docs: 4000, api: 3000 },
  });

  expect(labels).toStrictEqual([
    { label: 'web--shop', service: null },
    { label: 'api--web--shop', service: 'api' },
    { label: 'docs--web--shop', service: 'docs' },
  ]);
});
