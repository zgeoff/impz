import { expect, test } from 'bun:test';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { collectPublicImps } from './collect-public-imps';

test('it collects the imps with an exposure', () => {
  const web = buildMockCoreImp({ id: 'imp-web', name: 'web', project: 'shop' });
  const dev = buildMockCoreImp({ id: 'imp-dev', name: 'dev', project: 'shop' });

  expect(collectPublicImps([web, dev], new Map([[web.id, {}]]))).toStrictEqual([web]);
});

test('it leaves out an imp whose host label another imp shares, public or not', () => {
  const inProject = buildMockCoreImp({ id: 'imp-1', name: 'web', project: 'shop' });
  const bare = buildMockCoreImp({ id: 'imp-2', name: 'web--shop', project: null });

  expect(collectPublicImps([inProject, bare], new Map([[inProject.id, {}]]))).toStrictEqual([]);
});
