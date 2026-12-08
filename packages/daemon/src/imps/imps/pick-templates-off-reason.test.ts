import { expect, test } from 'bun:test';
import { pickTemplatesOffReason } from './pick-templates-off-reason';
import { TEMPLATES_OFF_REASON } from './templates-off-reason';

test.each([
  {
    name: 'templates on, namespaces off',
    isOn: true,
    hasNetns: false,
    expected: TEMPLATES_OFF_REASON,
  },
  { name: 'templates on, namespaces on', isOn: true, hasNetns: true, expected: null },
  { name: 'templates off, namespaces off', isOn: false, hasNetns: false, expected: null },
])('#pickTemplatesOffReason answers for $name', (row) => {
  const guestNetns = row.hasNetns ? { instance: 'dev' } : null;

  expect(pickTemplatesOffReason({ bootTemplates: row.isOn, guestNetns })).toBe(row.expected);
});
