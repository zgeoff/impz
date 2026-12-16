import { expect, test } from 'bun:test';
import { requireApprovedPlacement } from './require-approved-placement';

test('it accepts an imp whose project and labels are the approved ones', () => {
  expect(() => {
    requireApprovedPlacement(
      { name: 'web', project: 'shop', labels: { tier: 'web', zone: 'a' } },
      { project: 'shop', labels: { zone: 'a', tier: 'web' } },
    );
  }).not.toThrow();
});

test.each([
  {
    held: { project: 'blog', labels: { tier: 'web' } },
    approved: { project: 'shop', labels: { tier: 'web' } },
    message: 'imp blog/web changed its project or labels during the call; nothing was changed',
  },
  {
    held: { project: null, labels: { tier: 'web' } },
    approved: { project: 'shop', labels: { tier: 'web' } },
    message: 'imp web changed its project or labels during the call; nothing was changed',
  },
  {
    held: { project: 'shop', labels: { tier: 'db' } },
    approved: { project: 'shop', labels: { tier: 'web' } },
    message: 'imp shop/web changed its project or labels during the call; nothing was changed',
  },
  {
    held: { project: 'shop', labels: {} },
    approved: { project: 'shop', labels: { tier: 'web' } },
    message: 'imp shop/web changed its project or labels during the call; nothing was changed',
  },
])('it refuses an imp now in project $held.project with labels $held.labels', (row) => {
  expect(() => {
    requireApprovedPlacement({ name: 'web', ...row.held }, row.approved);
  }).toThrowWithMessage(Error, row.message);
});
