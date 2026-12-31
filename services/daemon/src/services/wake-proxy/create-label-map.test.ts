import { expect, test } from 'bun:test';
import type { Imp } from '../../core/write-imp/imp';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { createLabelMap } from './create-label-map';

test('it finds an imp by its own label and by the label of each service', async () => {
  const labels = createLabelMap();

  const imp = buildMockCoreImp({
    id: 'imp-1',
    name: 'web',
    project: 'shop',
    servicePorts: { api: 8080 },
  });

  await labels.runPass(() => Promise.resolve([imp]));

  expect({
    own: labels.findHolder('web--shop'),
    service: labels.findHolder('api--web--shop'),
    bare: labels.findHolder('web'),
  }).toStrictEqual({
    own: { id: 'imp-1', service: null },
    service: { id: 'imp-1', service: 'api' },
    bare: null,
  });
});

test('it finds no imp by a label that two imps hold', () => {
  const labels = createLabelMap();

  labels.followImp('imp-1', buildMockCoreImp({ id: 'imp-1', name: 'web', project: 'shop' }));
  labels.followImp('imp-2', buildMockCoreImp({ id: 'imp-2', name: 'web--shop', project: null }));

  expect(labels.findHolder('web--shop')).toBeNull();
});

test('it finds the imp that still holds a shared label once the other left it', () => {
  const labels = createLabelMap();

  labels.followImp('imp-1', buildMockCoreImp({ id: 'imp-1', name: 'web', project: 'shop' }));
  labels.followImp('imp-2', buildMockCoreImp({ id: 'imp-2', name: 'web--shop', project: null }));
  labels.followImp('imp-1', null);

  expect(labels.findHolder('web--shop')).toStrictEqual({ id: 'imp-2', service: null });
});

test('it forgets the labels that an imp had before a change', () => {
  const labels = createLabelMap();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: null });

  labels.followImp('imp-1', imp);
  labels.followImp('imp-1', { ...imp, project: 'shop', servicePorts: {} });

  expect({
    old: labels.findHolder('web'),
    oldService: labels.findHolder('web--web'),
    now: labels.findHolder('web--shop'),
  }).toStrictEqual({ old: null, oldService: null, now: { id: 'imp-1', service: null } });
});

test('it keeps a change that came while a pass was reading the imps', async () => {
  const labels = createLabelMap();
  const read = Promise.withResolvers<readonly Imp[]>();
  const old = buildMockCoreImp({ id: 'imp-1', name: 'old', project: null });
  const pass = labels.runPass(() => read.promise);

  labels.followImp('imp-1', { ...old, name: 'new' });
  read.resolve([old]);

  await pass;

  expect({ old: labels.findHolder('old'), now: labels.findHolder('new') }).toStrictEqual({
    old: null,
    now: { id: 'imp-1', service: null },
  });
});

test('it forgets an imp that a pass no longer reads', async () => {
  const labels = createLabelMap();

  labels.followImp('imp-1', buildMockCoreImp({ id: 'imp-1', name: 'web', project: null }));

  await labels.runPass(() => Promise.resolve([]));

  expect(labels.listImps()).toStrictEqual([]);
  expect(labels.findHolder('web')).toBeNull();
});

test('it keeps what it knew when a pass fails to read the imps', async () => {
  const labels = createLabelMap();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: null });

  labels.followImp('imp-1', imp);

  const pass = labels.runPass(() => Promise.reject(new Error('the database failed')));

  await expect(pass).rejects.toThrow('the database failed');

  expect(labels.listImps()).toStrictEqual([imp]);
});
