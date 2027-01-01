import { expect, test } from 'bun:test';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { toImpAttributes } from './to-imp-attributes';

test('#toImpAttributes keeps the identity, project, owner and labels of an imp', () => {
  const imp = buildMockCoreImp({
    id: 'a1',
    name: 'pr-142',
    project: 'shop',
    owner: { iss: 'host:h1', sub: 'token:t1' },
    labels: { env: 'dev' },
  });

  expect(toImpAttributes(imp)).toStrictEqual({
    id: 'a1',
    name: 'pr-142',
    project: 'shop',
    owner: { iss: 'host:h1', sub: 'token:t1' },
    labels: { env: 'dev' },
  });
});

test('#toImpAttributes keeps an imp with no project and no owner as null', () => {
  const imp = buildMockCoreImp({ project: null, owner: null, labels: {} });

  expect(toImpAttributes(imp)).toMatchObject({ project: null, owner: null, labels: {} });
});
