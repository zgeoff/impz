import { expect, test } from 'bun:test';
import type { GrantOptions } from '../../platform/db/create-checked-grant';
import { restoreGrants } from './restore-grants';

function setupTest() {
  const calls: { secret: string; options: GrantOptions | undefined }[] = [];

  const refused = new Set<string>();

  const grants = {
    addGrant: (
      _target: unknown,
      secret: string,
      _authority?: unknown,
      options?: Readonly<GrantOptions>,
    ) => {
      calls.push({ secret, options });

      return refused.has(secret)
        ? Promise.reject(new Error(`${secret} was refused`))
        : Promise.resolve();
    },
  };

  const imp = { kind: 'resolved', imp: { id: 'i1', project: null, name: 'dev' } } as const;

  return { calls, refused, grants, imp };
}

test('it restores a grant from before scopes as one that takes every repo of a github-app secret', async () => {
  const ctx = setupTest();

  await restoreGrants({ grants: ctx.grants }, ctx.imp, {
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
    grantsScoped: false,
  });

  expect(ctx.calls).toStrictEqual([
    { secret: 'npm', options: { filter: undefined, isUnscopedRestore: true } },
    { secret: 'gh', options: { filter: { methods: ['GET'] }, isUnscopedRestore: true } },
  ]);
});

test('it restores a grant without a scope from 9.0.0 as one that a github-app secret refuses', async () => {
  const ctx = setupTest();

  await restoreGrants({ grants: ctx.grants }, ctx.imp, {
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
    grantsScoped: true,
  });

  expect(ctx.calls).toStrictEqual([
    { secret: 'npm', options: { filter: undefined, isUnscopedRestore: false } },
    { secret: 'gh', options: { filter: { methods: ['GET'] }, isUnscopedRestore: false } },
  ]);
});

test('it restores a scoped grant with its scope and the binding of the source secret', async () => {
  const ctx = setupTest();

  await restoreGrants({ grants: ctx.grants }, ctx.imp, {
    grants: [],
    filteredGrants: [],
    grantsScoped: true,
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: { kind: 'github-app', repositories: ['widgets'] },
        clientId: 'Iv1.fake',
        installationId: '4242',
        permissions: null,
        repoPins: null,
      },
    ],
  });

  expect(ctx.calls).toStrictEqual([
    {
      secret: 'app',
      options: {
        filter: null,
        scope: { kind: 'github-app', repositories: ['widgets'] },
        repoPins: null,
        binding: { clientId: 'Iv1.fake', installationId: '4242', permissions: null },
      },
    },
  ]);
});

test('it skips and reports a scoped grant whose scope it could not read, and adds no grant for it', async () => {
  const ctx = setupTest();

  const skipped = await restoreGrants({ grants: ctx.grants }, ctx.imp, {
    grants: [],
    filteredGrants: [],
    grantsScoped: true,
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: null,
        clientId: 'Iv1.fake',
        installationId: '4242',
        permissions: null,
        repoPins: null,
      },
    ],
  });

  expect(skipped).toStrictEqual([{ secret: 'app', reason: expect.toInclude('does not know') }]);
  expect(ctx.calls).toStrictEqual([]);
});

test('it reports each grant that a restore refuses, and goes on with the rest', async () => {
  const ctx = setupTest();

  ctx.refused.add('app');

  const skipped = await restoreGrants({ grants: ctx.grants }, ctx.imp, {
    grants: ['npm'],
    filteredGrants: [],
    grantsScoped: true,
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: { kind: 'github-app', repositories: 'all' },
        clientId: 'Iv1.fake',
        installationId: '4242',
        permissions: null,
        repoPins: null,
      },
    ],
  });

  expect(skipped).toStrictEqual([{ secret: 'app', reason: 'app was refused' }]);
  expect(ctx.calls.map((call) => call.secret)).toStrictEqual(['npm', 'app']);
});
