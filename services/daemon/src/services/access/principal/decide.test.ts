import { expect, test } from 'bun:test';
import type { AccessGrant, ImpAttributes, Scope } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';
import { buildMockImpAttributes } from '../../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import type { Decision, Target } from '../types';
import { decide } from './decide';

type ImpKey = 'shop' | 'dev' | 'other';

function setupTest() {
  const imps: Record<ImpKey, ImpAttributes> = {
    shop: buildMockImpAttributes({ name: 'pr-142', project: 'shop', id: 'imp-shop' }),
    dev: buildMockImpAttributes({ name: 'dev-a', id: 'imp-dev', labels: { team: 'web' } }),
    other: buildMockImpAttributes({ name: 'prod-a', id: 'imp-prod' }),
  };

  return { imps, now: 1_000_000 };
}

test.each<{
  title: string;
  grants: AccessGrant[];
  scope: Scope;
  target: Target;
  expected: Decision;
}>([
  {
    title: 'a scoped grant on an any target',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
    scope: 'read',
    target: { on: 'any' },
    expected: { allowed: true, by: { scope: 'read', on: { projects: ['shop'] } } },
  },
  {
    title: 'a scoped grant on a host target',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
    scope: 'read',
    target: { on: 'host' },
    expected: {
      allowed: false,
      message: 'token ci is limited to some imps; this call is host-wide',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'an all grant on a host target',
    grants: [{ scope: 'read', on: 'all' }],
    scope: 'read',
    target: { on: 'host' },
    expected: { allowed: true, by: { scope: 'read', on: 'all' } },
  },
  {
    title: 'a grant above the scope on an any target',
    grants: [{ scope: 'manage', on: { names: ['x'] } }],
    scope: 'read',
    target: { on: 'any' },
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['x'] } } },
  },
  {
    title: 'a grant below the scope on an any target',
    grants: [{ scope: 'read', on: 'all' }],
    scope: 'exec',
    target: { on: 'any' },
    expected: {
      allowed: false,
      message: 'token ci has scope read; this needs exec',
      reason: 'scope',
      closest: { scope: 'read', on: 'all' },
    },
  },
  {
    title: 'no grant on an any target',
    grants: [],
    scope: 'read',
    target: { on: 'any' },
    expected: {
      allowed: false,
      message: 'token ci has no grants; this needs read',
      reason: 'scope',
      closest: null,
    },
  },
  {
    title: 'a low all grant beside a high selector on a host target',
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: {} },
    ],
    scope: 'manage',
    target: { on: 'host' },
    expected: {
      allowed: false,
      message: 'token ci is limited to some imps; this call is host-wide',
      reason: null,
      closest: { scope: 'read', on: 'all' },
    },
  },
])('#decide answers $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants, display: 'ci' });

  expect(decide({ principal, scope: row.scope, target: row.target, now: ctx.now })).toStrictEqual(
    row.expected,
  );
});

test('#decide refuses a call above every grant, with the closest grant', () => {
  const ctx = setupTest();
  const grant: AccessGrant = { scope: 'read', on: { projects: ['shop'] } };
  const principal = buildMockPrincipal({ grants: [grant], kind: 'token', display: 'ci' });
  const target: Target = { on: 'imps', imps: [ctx.imps.shop], becomes: null };

  expect(decide({ principal, scope: 'exec', target, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'token ci has scope read; this needs exec',
    reason: 'scope',
    closest: grant,
  });
});

test('#decide refuses a principal with no grants', () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [], kind: 'ssh', display: 'key' });

  expect(decide({ principal, scope: 'read', target: { on: 'any' }, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'ssh key has no grants; this needs read',
    reason: 'scope',
    closest: null,
  });
});

test.each<{ title: string; expiresAt: number | null; expected: Decision }>([
  {
    title: 'at its expiry',
    expiresAt: 1_000_000,
    expected: {
      allowed: false,
      message: 'token ci has expired',
      reason: null,
      closest: { scope: 'manage', on: 'all' },
    },
  },
  {
    title: 'after its expiry',
    expiresAt: 999_999,
    expected: {
      allowed: false,
      message: 'token ci has expired',
      reason: null,
      closest: { scope: 'manage', on: 'all' },
    },
  },
  {
    title: 'before its expiry',
    expiresAt: 1_000_001,
    expected: { allowed: true, by: { scope: 'manage', on: 'all' } },
  },
  {
    title: 'with no expiry',
    expiresAt: null,
    expected: { allowed: true, by: { scope: 'manage', on: 'all' } },
  },
])('#decide answers a principal $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ expiresAt: row.expiresAt, display: 'ci' });

  expect(decide({ principal, scope: 'read', target: { on: 'any' }, now: ctx.now })).toStrictEqual(
    row.expected,
  );
});

test.each<{ title: string; grants: AccessGrant[]; imps: ImpKey[]; expected: Decision }>([
  {
    title: 'a project grant on an imp in the project',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    imps: ['shop'],
    expected: { allowed: true, by: { scope: 'exec', on: { projects: ['shop'] } } },
  },
  {
    title: 'a project grant on an imp with no project',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    imps: ['dev'],
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a name grant on a matching imp',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    imps: ['dev'],
    expected: { allowed: true, by: { scope: 'exec', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a name grant on an imp in a project',
    grants: [{ scope: 'exec', on: { names: ['pr-*'] } }],
    imps: ['shop'],
    expected: {
      allowed: false,
      message: 'token ci may not touch imp shop/pr-142',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a name grant when one of two imps is outside',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    imps: ['dev', 'other'],
    expected: {
      allowed: false,
      message: 'token ci may not touch imp prod-a',
      reason: 'imp_out_of_scope',
      closest: { scope: 'exec', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'two grants that cover one imp each',
    grants: [
      { scope: 'exec', on: { names: ['dev-*'] } },
      { scope: 'exec', on: { projects: ['shop'] } },
    ],
    imps: ['dev', 'shop'],
    expected: { allowed: true, by: { scope: 'exec', on: { names: ['dev-*'] } } },
  },
  {
    title: 'an owner grant on an imp with no owner',
    grants: [{ scope: 'exec', on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] } }],
    imps: ['dev'],
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a self grant on the principal imp',
    grants: [{ scope: 'exec', on: 'self' }],
    imps: ['dev'],
    expected: { allowed: true, by: { scope: 'exec', on: 'self' } },
  },
  {
    title: 'a self grant on another imp',
    grants: [{ scope: 'exec', on: 'self' }],
    imps: ['other'],
    expected: {
      allowed: false,
      message: 'token ci may not touch imp prod-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
])('#decide answers $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants, impId: 'imp-dev', display: 'ci' });
  const target: Target = { on: 'imps', imps: row.imps.map((key) => ctx.imps[key]), becomes: null };

  expect(decide({ principal, scope: 'exec', target, now: ctx.now })).toStrictEqual(row.expected);
});

test('#decide names the grant that matched the first imp', () => {
  const ctx = setupTest();
  const byName: AccessGrant = { scope: 'exec', on: { names: ['dev-*'] } };
  const byProject: AccessGrant = { scope: 'exec', on: { projects: ['shop'] } };
  const principal = buildMockPrincipal({ grants: [byName, byProject] });
  const target: Target = { on: 'imps', imps: [ctx.imps.shop, ctx.imps.dev], becomes: null };

  expect(decide({ principal, scope: 'exec', target, now: ctx.now })).toStrictEqual({
    allowed: true,
    by: byProject,
  });
});

test('#decide picks as closest the grant that reached the most imps over a higher scope', () => {
  const ctx = setupTest();
  const reachesTwo: AccessGrant = { scope: 'read', on: { names: ['dev-*', 'prod-*'] } };
  const reachesOne: AccessGrant = { scope: 'exec', on: { projects: ['shop'] } };
  const reachesNone: AccessGrant = { scope: 'manage', on: { projects: ['blog'] } };

  const principal = buildMockPrincipal({
    grants: [reachesNone, reachesOne, reachesTwo],
    display: 'ci',
  });

  const target: Target = {
    on: 'imps',
    imps: [ctx.imps.dev, ctx.imps.other, ctx.imps.shop],
    becomes: null,
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'token ci may not touch imp dev-a',
    reason: 'imp_out_of_scope',
    closest: reachesTwo,
  });
});

test('#decide picks as closest the highest scope among grants that reached as many imps', () => {
  const ctx = setupTest();
  const lower: AccessGrant = { scope: 'read', on: { names: ['dev-*', 'prod-*'] } };
  const higher: AccessGrant = { scope: 'exec', on: { names: ['dev-*', 'prod-*'] } };
  const principal = buildMockPrincipal({ grants: [lower, higher], display: 'ci' });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev, ctx.imps.other], becomes: null };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'token ci has scope exec; this needs manage',
    reason: 'scope',
    closest: higher,
  });
});

test('#decide leaves closest empty when no grant reaches an imp', () => {
  const ctx = setupTest();
  const grants: AccessGrant[] = [{ scope: 'manage', on: { projects: ['blog'] } }];
  const principal = buildMockPrincipal({ grants, display: 'ci' });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes: null };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'token ci may not touch imp dev-a',
    reason: 'imp_out_of_scope',
    closest: null,
  });
});

test.each<{
  title: string;
  grants: AccessGrant[];
  becomes: Partial<ImpAttributes>;
  expected: Decision;
}>([
  {
    title: 'a relabel within the grant',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    becomes: { labels: { team: 'web', tier: 'a' } },
    expected: { allowed: true, by: { scope: 'manage', on: { labels: { team: 'web' } } } },
  },
  {
    title: 'a relabel out of the grant',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    becomes: { labels: { team: 'api' } },
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a move into a project',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    becomes: { project: 'shop' },
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a rename out of the name glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    becomes: { name: 'prod-a' },
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a change that two grants cover only apart',
    grants: [
      { scope: 'manage', on: { projects: ['-'] } },
      { scope: 'manage', on: { projects: ['shop'] } },
    ],
    becomes: { project: 'shop' },
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
])('#decide answers becomes with $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants, display: 'ci' });
  const becomes: ImpAttributes = { ...ctx.imps.dev, ...row.becomes };
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test.each<{
  title: string;
  grants: AccessGrant[];
  creates: Omit<ImpAttributes, 'id' | 'owner'>;
  expected: Decision;
}>([
  {
    title: 'a new imp in the project',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    creates: { name: 'new-a', project: 'shop', labels: {} },
    expected: { allowed: true, by: { scope: 'manage', on: { projects: ['shop'] } } },
  },
  {
    title: 'a new imp in another project',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    creates: { name: 'new-a', project: null, labels: {} },
    expected: {
      allowed: false,
      message: 'token ci may not create imp new-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a new imp named out of the glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    creates: { name: 'prod-a', project: null, labels: {} },
    expected: {
      allowed: false,
      message: 'token ci may not create imp prod-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a new imp named in the glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    creates: { name: 'dev-b', project: null, labels: {} },
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a new imp without the label',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    creates: { name: 'new-a', project: null, labels: {} },
    expected: {
      allowed: false,
      message: 'token ci may not create imp new-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a new imp owned by the caller',
    grants: [{ scope: 'manage', on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] } }],
    creates: { name: 'new-a', project: null, labels: {} },
    expected: {
      allowed: true,
      by: { scope: 'manage', on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] } },
    },
  },
  {
    title: 'a new imp under a self grant',
    grants: [{ scope: 'manage', on: 'self' }],
    creates: { name: 'new-a', project: null, labels: {} },
    expected: {
      allowed: false,
      message: 'token ci may not create imp new-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
])('#decide answers create with $title', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: row.grants,
    id: { iss: 'host:test', sub: 'token:owner' },
    impId: 'imp-self',
    display: 'ci',
  });

  const target: Target = { on: 'create', creates: row.creates };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test('#decide refuses a principal that cannot own a create under a grant on its own ID as owner', () => {
  const ctx = setupTest();
  const id = { iss: 'host:test', sub: 'tailnet:runner' };

  const principal = buildMockPrincipal({
    id,
    kind: 'tailnet',
    display: 'runner',
    grants: [{ scope: 'manage', on: { owners: [id] } }],
    canOwn: false,
  });

  const target: Target = { on: 'create', creates: { name: 'new-a', project: null, labels: {} } };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual({
    allowed: false,
    message: 'tailnet runner may not create imp new-a',
    reason: 'imp_out_of_scope',
    closest: null,
  });
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  image: Partial<Extract<Target, { on: 'image' }>>;
  source: ImpKey | null;
  expected: Decision;
}>([
  {
    title: 'an all grant, which needs no prefix',
    principal: { grants: [{ scope: 'manage', on: 'all' }] },
    image: {},
    source: null,
    expected: { allowed: true, by: { scope: 'manage', on: 'all' } },
  },
  {
    title: 'a limited caller adding a pinned ref in its prefix',
    principal: {},
    image: {},
    source: null,
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a limited caller with no prefix',
    principal: { imageRefPrefix: null },
    image: {},
    source: null,
    expected: {
      allowed: false,
      message: 'token ci is limited to some imps; this call is host-wide',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller adding a ref outside its prefix',
    principal: {},
    image: { ref: `docker.io/x/app@sha256:${'a'.repeat(64)}` },
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may add only images whose ref starts with ghcr.io/org/',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller adding a tag',
    principal: {},
    image: { ref: 'ghcr.io/org/app:latest' },
    source: null,
    expected: {
      allowed: false,
      message:
        'token ci may add only an image ref pinned by digest, such as ghcr.io/org/app@sha256:…',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller adding with no ref and no imp',
    principal: {},
    image: { ref: null },
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may add only an image from a ref, not a template',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller adding an image named out of its globs',
    principal: {},
    image: { name: 'prod-img' },
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may not add image prod-img',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a limited caller adding from an imp it covers',
    principal: {},
    image: { ref: null },
    source: 'dev',
    expected: {
      allowed: false,
      message: 'token ci may add only an image from a ref, not a template',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller adding from an imp out of reach',
    principal: {},
    image: { ref: null },
    source: 'other',
    expected: {
      allowed: false,
      message: 'token ci may add only an image from a ref, not a template',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'a limited caller adding a ref and an imp',
    principal: {},
    image: {},
    source: 'dev',
    expected: {
      allowed: false,
      message: 'token ci may add only an image from a ref, not a template',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller pinning a held image by digest in its prefix',
    principal: {},
    image: { held: true, ref: `ghcr.io/org/app@sha256:${'a'.repeat(64)}` },
    source: null,
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a limited caller pinning a held tag in its prefix',
    principal: {},
    image: { held: true, ref: 'ghcr.io/org/app:latest' },
    source: null,
    expected: {
      allowed: false,
      message:
        'token ci may pin or unpin only an image ref pinned by digest, such as ghcr.io/org/app@sha256:…',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller pinning a held image outside its prefix',
    principal: {},
    image: { held: true, ref: 'docker.io/x/app:latest' },
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may pin or unpin only images whose ref starts with ghcr.io/org/',
      reason: null,
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller pinning an image that is not held',
    principal: {},
    image: { held: true, ref: null },
    source: null,
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a project grant, which has no image names',
    principal: { grants: [{ scope: 'manage', on: { projects: ['shop'] } }] },
    image: {},
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may not add image dev-img',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a name grant that also needs a label',
    principal: {
      grants: [{ scope: 'manage', on: { names: ['dev-*'], labels: { team: 'web' } } }],
    },
    image: {},
    source: null,
    expected: {
      allowed: false,
      message: 'token ci may not add image dev-img',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'a held image whose name and source imp are covered by different grants',
    principal: {
      grants: [
        { scope: 'manage', on: { names: ['img-*'] } },
        { scope: 'manage', on: { projects: ['-'] } },
      ],
    },
    image: { name: 'img-a', held: true, ref: null },
    source: 'dev',
    expected: { allowed: true, by: { scope: 'manage', on: { projects: ['-'] } } },
  },
  {
    title: 'a held image whose source imp no grant reaches, though one covers its name',
    principal: {
      grants: [
        { scope: 'manage', on: { names: ['img-*'] } },
        { scope: 'manage', on: { projects: ['-'] } },
      ],
    },
    image: { name: 'img-a', held: true, ref: null },
    source: 'shop',
    expected: {
      allowed: false,
      message: 'token ci may not touch imp shop/pr-142',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
])('#decide answers image with $title', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    imageRefPrefix: 'ghcr.io/org/',
    display: 'ci',
    ...row.principal,
  });

  const target: Target = {
    on: 'image',
    name: 'dev-img',
    ref: `ghcr.io/org/app@sha256:${'a'.repeat(64)}`,
    sourceImp: row.source === null ? null : ctx.imps[row.source],
    held: false,
    ...row.image,
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  secret: { generation?: string | null };
  expected: Decision;
}>([
  {
    title: 'an all grant, which needs no grantable entry',
    principal: { grants: [{ scope: 'manage', on: 'all' }] },
    secret: {},
    expected: { allowed: true, by: { scope: 'manage', on: 'all' } },
  },
  {
    title: 'a limited caller with the current generation',
    principal: { grantable: [{ name: 'token', generation: 'g2' }] },
    secret: {},
    expected: { allowed: true, by: { scope: 'manage', on: { names: ['dev-*'] } } },
  },
  {
    title: 'a limited caller with a stale generation',
    principal: { grantable: [{ name: 'token', generation: 'g1' }] },
    secret: {},
    expected: {
      allowed: false,
      message: 'token ci may not grant or revoke secret token',
      reason: 'not_grantable',
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller whose secret has been deleted',
    principal: { grantable: [{ name: 'token', generation: 'g2' }] },
    secret: { generation: null },
    expected: {
      allowed: false,
      message: 'token ci may not grant or revoke secret token',
      reason: 'not_grantable',
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller with no entry',
    principal: {},
    secret: {},
    expected: {
      allowed: false,
      message: 'token ci may not grant or revoke secret token',
      reason: 'not_grantable',
      closest: { scope: 'manage', on: { names: ['dev-*'] } },
    },
  },
  {
    title: 'a limited caller out of reach of the imp',
    principal: {
      grants: [{ scope: 'manage', on: { names: ['prod-*'] } }],
      grantable: [{ name: 'token', generation: 'g2' }],
    },
    secret: {},
    expected: {
      allowed: false,
      message: 'token ci may not touch imp dev-a',
      reason: 'imp_out_of_scope',
      closest: null,
    },
  },
  {
    title: 'an oauth caller',
    principal: { kind: 'oauth', grants: [{ scope: 'manage', on: 'all' }] },
    secret: {},
    expected: {
      allowed: false,
      message: 'oauth ci may not grant or revoke secrets',
      reason: null,
      closest: { scope: 'manage', on: 'all' },
    },
  },
  {
    title: 'a service caller',
    principal: { kind: 'service', grants: [{ scope: 'manage', on: 'all' }] },
    secret: {},
    expected: {
      allowed: false,
      message: 'service ci may not grant or revoke secrets',
      reason: null,
      closest: { scope: 'manage', on: 'all' },
    },
  },
])('#decide answers grant with $title', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    display: 'ci',
    ...row.principal,
  });

  const target: Target = {
    on: 'grant',
    imps: [ctx.imps.dev],
    secret: { name: 'token', generation: 'g2', ...row.secret },
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test.each<{ title: string; grantable: Principal['grantable']; expected: Decision }>([
  {
    title: 'a caller that may grant secrets',
    grantable: [{ name: 'token', generation: 'g1' }],
    expected: {
      allowed: false,
      message: 'token ci may grant secrets, so it may not fork or move an imp',
      reason: null,
      closest: { scope: 'manage', on: 'all' },
    },
  },
  {
    title: 'a caller with no grantable secrets',
    grantable: [],
    expected: { allowed: true, by: { scope: 'manage', on: 'all' } },
  },
])('#decide answers a fork or move of an imp for $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grantable: row.grantable, display: 'ci' });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes: null, forksOrMoves: true };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  move: Partial<Extract<Target, { on: 'move' }>>;
  expected: Decision;
}>([
  {
    title: 'the ticket peer in an allowed phase',
    principal: {},
    move: {},
    expected: { allowed: true, by: null },
  },
  {
    title: 'a peer that is not the ticket peer',
    principal: {},
    move: { ticketPeer: { iss: 'host:x', sub: 'host:x' } },
    expected: {
      allowed: false,
      message: 'token ci is not the peer of this move ticket',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'a call the phase does not allow',
    principal: {},
    move: { isAllowedNow: false },
    expected: {
      allowed: false,
      message: 'the move ticket is not in a phase that allows this call',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'an expired ticket',
    principal: {},
    move: { expiresAt: 1_000_000 },
    expected: {
      allowed: false,
      message: 'the move ticket has expired',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'an expired ticket on ask or done',
    principal: {},
    move: { expiresAt: 1_000_000, survivesExpiry: true },
    expected: { allowed: true, by: null },
  },
  {
    title: 'an expired principal',
    principal: { expiresAt: 1_000_000 },
    move: {},
    expected: {
      allowed: false,
      message: 'token ci has expired',
      reason: null,
      closest: null,
    },
  },
  {
    title: 'a principal that may grant secrets',
    principal: { grantable: [{ name: 'token', generation: 'g1' }] },
    move: {},
    expected: {
      allowed: false,
      message: 'token ci may grant secrets, so it may not fork or move an imp',
      reason: null,
      closest: null,
    },
  },
])('#decide answers move with $title', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [], display: 'ci', ...row.principal });

  const target: Target = {
    on: 'move',
    peer: { iss: 'host:peer', sub: 'host:peer' },
    ticketPeer: { iss: 'host:peer', sub: 'host:peer' },
    expiresAt: 1_000_010,
    isAllowedNow: true,
    survivesExpiry: false,
    ...row.move,
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual(row.expected);
});

test.each<{ title: string; grants: AccessGrant[]; allowed: boolean }>([
  {
    title: 'a name grant of *',
    grants: [{ scope: 'manage', on: { names: ['*'] } }],
    allowed: false,
  },
  { title: 'an all grant', grants: [{ scope: 'manage', on: 'all' }], allowed: true },
])('#decide on an imp with no name, $title', (row) => {
  const ctx = setupTest();

  const decision = decide({
    principal: buildMockPrincipal({ grants: row.grants }),
    scope: 'manage',
    target: {
      on: 'imps',
      imps: [{ ...ctx.imps.dev, id: '', name: '' }],
      becomes: null,
    },
    now: ctx.now,
  });

  expect(decision.allowed).toBe(row.allowed);
});
