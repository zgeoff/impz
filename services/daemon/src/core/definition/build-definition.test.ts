import { expect, expectTypeOf, test } from 'bun:test';
import { buildMockDefinition } from '../../test-utils/imps/build-mock-definition';
import type { Definition } from '../write-imp/imp';
import { buildDefinition } from './build-definition';
import type { Given } from './field-rules';

test('it starts with every supplied field and no cold boots', () => {
  const { coldBoots, ...given } = buildMockDefinition({ needsNewIdentity: true });

  expect(buildDefinition({ path: 'new', given })).toStrictEqual({ ...given, coldBoots: [] });
});

test('it gives a twin its own identity and keeps disk, ports and growth', () => {
  const from = buildMockDefinition();
  const given = { name: 'kiln', owner: null, labels: { zone: 'south' }, project: 'south' };

  expect(buildDefinition({ path: 'twin', from, given })).toStrictEqual({
    ...from,
    ...given,
    needsNewIdentity: true,
    coldBoots: [],
  });
});

test('it carries every field of the same imp without its runtime state', () => {
  const definition = buildMockDefinition({ needsNewIdentity: true });
  const from = { ...definition, slot: 9, id: 'old', uses: { ssh: 3 }, state: 'running' };

  expect(buildDefinition({ path: 'same', from })).toStrictEqual(definition);
});

test.each([true, false])(
  'it restores the supplied identity reset %p without the old cold boots',
  (needsNewIdentity) => {
    const from = buildMockDefinition({ needsNewIdentity: !needsNewIdentity });
    const given = { name: 'basin', needsNewIdentity };

    expect(buildDefinition({ path: 'kept', from, given })).toStrictEqual({
      ...from,
      ...given,
      coldBoots: [],
    });
  },
);

test('it takes the saved definition by value', () => {
  const labels = { zone: 'west' };
  const servicePorts = { web: 8765 };
  const owner = { iss: 'host:spire', sub: 'token:build' };
  const coldBoots = [{ bootID: 'boot', cause: 'start', atMs: 829 }];
  const from = buildMockDefinition({ labels, servicePorts, owner, coldBoots });
  const before = structuredClone(from);
  const copy = buildDefinition({ path: 'same', from });

  labels.zone = 'south';
  servicePorts.web = 8876;
  owner.sub = 'token:other';

  coldBoots.shift();

  expect(copy).toStrictEqual(before);
});

test('it never makes a carried field or a fixed field depend on a hidden override', () => {
  const from = buildMockDefinition();

  const given = {
    name: 'silo',
    project: null,
    owner: null,
    labels: {},
    httpPort: 3333,
    needsNewIdentity: false,
  };

  expect(buildDefinition({ path: 'twin', from, given })).toStrictEqual({
    ...from,
    name: 'silo',
    project: null,
    owner: null,
    labels: {},
    needsNewIdentity: true,
    coldBoots: [],
  });
});

test('it rejects missing own fields even when inherited', () => {
  const from = buildMockDefinition();
  const given = { name: 'silo', project: null, labels: {}, owner: null };

  Object.setPrototypeOf(given, { owner: null });
  Reflect.deleteProperty(given, 'owner');

  expect(() => buildDefinition({ path: 'twin', from, given })).toThrow();
});

test('it requires the right source for each path', () => {
  type Source = Parameters<typeof buildDefinition>[0];

  expectTypeOf<{ path: 'same'; from: Definition; given: object }>().not.toExtend<Source>();

  expectTypeOf<{
    path: 'kept';
    from: Definition;
    given: { name: string };
  }>().not.toExtend<Source>();

  expectTypeOf<{
    path: 'twin';
    from: Definition;
    given: Omit<Given<'twin'>, 'owner'>;
  }>().not.toExtend<Source>();

  expectTypeOf<{ path: 'new'; given: Omit<Given<'new'>, 'httpPort'> }>().not.toExtend<Source>();
});
