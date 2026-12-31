import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../../test-utils/imps/build-mock-imp-record';
import { readAuditedImp } from './read-audited-imp';

test('it names a fork by its new name in the project of its source, with no ID', async () => {
  const source = buildMockImpRecord({ name: 'pr-142', project: 'shop' });

  const read = await readAuditedImp(
    { procedure: 'imps.fork', access: null, input: { source: source.id, name: 'dev' } },
    () => Promise.resolve(source),
  );

  expect(read).toStrictEqual({ imp: { id: null, project: 'shop', name: 'dev' }, failure: null });
});

test.each([
  {
    source: 'shop/pr-142',
    title: 'its new name in the project of the source',
    imp: { id: null, project: 'shop', name: 'dev' },
  },
  {
    source: '0b7a3f64-5717-4562-b3fc-2c963f66afa6',
    title: 'no imp, not the new name with no project',
    imp: null,
  },
])(
  'it hands back the failure and $title when the read of the source $source fails',
  async (row) => {
    const failure = new Error('source read failed');

    const read = await readAuditedImp(
      { procedure: 'imps.fork', access: null, input: { source: row.source, name: 'dev' } },
      () => Promise.reject(failure),
    );

    expect(read).toStrictEqual({ imp: row.imp, failure: { reason: failure } });
  },
);
