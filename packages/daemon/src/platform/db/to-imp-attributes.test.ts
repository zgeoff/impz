import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { toImpAttributes } from './to-imp-attributes';

test('#toImpAttributes keeps the identity, project, owner and labels of a record', () => {
  const record = buildMockImpRecord({
    id: 'a1',
    name: 'pr-142',
    project: 'shop',
    owner: { iss: 'host:h1', sub: 'token:t1' },
    labels: { env: 'dev' },
  });

  expect(toImpAttributes(record)).toStrictEqual({
    id: 'a1',
    name: 'pr-142',
    project: 'shop',
    owner: { iss: 'host:h1', sub: 'token:t1' },
    labels: { env: 'dev' },
  });
});

test('#toImpAttributes keeps an imp with no project and no owner as null', () => {
  const record = buildMockImpRecord({ project: null, owner: null, labels: {} });

  expect(toImpAttributes(record)).toMatchObject({ project: null, owner: null, labels: {} });
});
