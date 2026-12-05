import { expect, test } from 'bun:test';
import type { AccessGrant, ForbiddenReason, ImpAttributes, Scope } from '@impz/api';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { decide } from './decide';
import type { Principal, Target } from './types';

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
  allowed: boolean;
}>([
  {
    title: 'a scoped grant on an any target',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
    scope: 'read',
    target: { on: 'any' },
    allowed: true,
  },
  {
    title: 'a scoped grant on a host target',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
    scope: 'read',
    target: { on: 'host' },
    allowed: false,
  },
  {
    title: 'an all grant on a host target',
    grants: [{ scope: 'read', on: 'all' }],
    scope: 'read',
    target: { on: 'host' },
    allowed: true,
  },
  {
    title: 'a grant above the scope on an any target',
    grants: [{ scope: 'manage', on: { names: ['x'] } }],
    scope: 'read',
    target: { on: 'any' },
    allowed: true,
  },
  {
    title: 'a grant below the scope on an any target',
    grants: [{ scope: 'read', on: 'all' }],
    scope: 'exec',
    target: { on: 'any' },
    allowed: false,
  },
  {
    title: 'no grant on an any target',
    grants: [],
    scope: 'read',
    target: { on: 'any' },
    allowed: false,
  },
  {
    title: 'a low all grant beside a high selector on a host target',
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: {} },
    ],
    scope: 'manage',
    target: { on: 'host' },
    allowed: false,
  },
])('#decide answers $title with $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants });

  expect(decide({ principal, scope: row.scope, target: row.target, now: ctx.now }).allowed).toBe(
    row.allowed,
  );
});

test('#decide names the grant that allowed an any target', () => {
  const ctx = setupTest();
  const grant: AccessGrant = { scope: 'exec', on: { projects: ['shop'] } };
  const principal = buildMockPrincipal({ grants: [grant] });

  expect(decide({ principal, scope: 'read', target: { on: 'any' }, now: ctx.now })).toStrictEqual({
    allowed: true,
    by: grant,
  });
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

test.each([
  { title: 'at its expiry', expiresAt: 1_000_000, allowed: false },
  { title: 'after its expiry', expiresAt: 999_999, allowed: false },
  { title: 'before its expiry', expiresAt: 1_000_001, allowed: true },
  { title: 'with no expiry', expiresAt: null, allowed: true },
])('#decide answers a principal $title with $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ expiresAt: row.expiresAt });

  expect(decide({ principal, scope: 'read', target: { on: 'any' }, now: ctx.now }).allowed).toBe(
    row.allowed,
  );
});

test.each<{ title: string; grants: AccessGrant[]; imps: ImpKey[]; allowed: boolean }>([
  {
    title: 'a project grant on an imp in the project',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    imps: ['shop'],
    allowed: true,
  },
  {
    title: 'a project grant on an imp with no project',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    imps: ['dev'],
    allowed: false,
  },
  {
    title: 'a name grant on a matching imp',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    imps: ['dev'],
    allowed: true,
  },
  {
    title: 'a name grant on an imp in a project',
    grants: [{ scope: 'exec', on: { names: ['pr-*'] } }],
    imps: ['shop'],
    allowed: false,
  },
  {
    title: 'a name grant when one of two imps is outside',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    imps: ['dev', 'other'],
    allowed: false,
  },
  {
    title: 'two grants that cover one imp each',
    grants: [
      { scope: 'exec', on: { names: ['dev-*'] } },
      { scope: 'exec', on: { projects: ['shop'] } },
    ],
    imps: ['dev', 'shop'],
    allowed: true,
  },
  {
    title: 'an owner grant on an imp with no owner',
    grants: [{ scope: 'exec', on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] } }],
    imps: ['dev'],
    allowed: false,
  },
  {
    title: 'a self grant on the principal imp',
    grants: [{ scope: 'exec', on: 'self' }],
    imps: ['dev'],
    allowed: true,
  },
  {
    title: 'a self grant on another imp',
    grants: [{ scope: 'exec', on: 'self' }],
    imps: ['other'],
    allowed: false,
  },
])('#decide answers $title with $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants, impId: 'imp-dev' });
  const target: Target = { on: 'imps', imps: row.imps.map((key) => ctx.imps[key]), becomes: null };

  expect(decide({ principal, scope: 'exec', target, now: ctx.now }).allowed).toBe(row.allowed);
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

test('#decide refuses an imp out of reach with imp_out_of_scope and its project and name', () => {
  const ctx = setupTest();
  const grants: AccessGrant[] = [{ scope: 'exec', on: { projects: ['blog'] } }];
  const principal = buildMockPrincipal({ grants, kind: 'token', display: 'ci' });
  const target: Target = { on: 'imps', imps: [ctx.imps.shop], becomes: null };

  expect(decide({ principal, scope: 'exec', target, now: ctx.now })).toMatchObject({
    allowed: false,
    message: 'token ci may not touch imp shop/pr-142',
    reason: 'imp_out_of_scope',
  });
});

test('#decide picks as closest the grant that reached the most imps, then the highest scope', () => {
  const ctx = setupTest();
  const none: AccessGrant = { scope: 'manage', on: { projects: ['blog'] } };
  const one: AccessGrant = { scope: 'read', on: { names: ['dev-*'] } };
  const oneHigher: AccessGrant = { scope: 'exec', on: { names: ['dev-*'] } };
  const principal = buildMockPrincipal({ grants: [none, one, oneHigher] });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev, ctx.imps.shop], becomes: null };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toMatchObject({
    allowed: false,
    closest: oneHigher,
  });
});

test('#decide leaves closest empty when no grant reaches an imp', () => {
  const ctx = setupTest();
  const grants: AccessGrant[] = [{ scope: 'manage', on: { projects: ['blog'] } }];
  const principal = buildMockPrincipal({ grants });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes: null };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toMatchObject({
    allowed: false,
    closest: null,
  });
});

test.each<{
  title: string;
  grants: AccessGrant[];
  becomes: Partial<ImpAttributes>;
  allowed: boolean;
}>([
  {
    title: 'a relabel within the grant',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    becomes: { labels: { team: 'web', tier: 'a' } },
    allowed: true,
  },
  {
    title: 'a relabel out of the grant',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    becomes: { labels: { team: 'api' } },
    allowed: false,
  },
  {
    title: 'a move into a project',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    becomes: { project: 'shop' },
    allowed: false,
  },
  {
    title: 'a rename out of the name glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    becomes: { name: 'prod-a' },
    allowed: false,
  },
  {
    title: 'a change that two grants cover only apart',
    grants: [
      { scope: 'manage', on: { projects: ['-'] } },
      { scope: 'manage', on: { projects: ['shop'] } },
    ],
    becomes: { project: 'shop' },
    allowed: false,
  },
])('#decide answers becomes with $title as $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: row.grants });
  const becomes: ImpAttributes = { ...ctx.imps.dev, ...row.becomes };
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now }).allowed).toBe(row.allowed);
});

test.each<{
  title: string;
  grants: AccessGrant[];
  creates: Omit<ImpAttributes, 'id' | 'owner'>;
  allowed: boolean;
}>([
  {
    title: 'a new imp in the project',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    creates: { name: 'new-a', project: 'shop', labels: {} },
    allowed: true,
  },
  {
    title: 'a new imp in another project',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    creates: { name: 'new-a', project: null, labels: {} },
    allowed: false,
  },
  {
    title: 'a new imp named out of the glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    creates: { name: 'prod-a', project: null, labels: {} },
    allowed: false,
  },
  {
    title: 'a new imp named in the glob',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    creates: { name: 'dev-b', project: null, labels: {} },
    allowed: true,
  },
  {
    title: 'a new imp without the label',
    grants: [{ scope: 'manage', on: { labels: { team: 'web' } } }],
    creates: { name: 'new-a', project: null, labels: {} },
    allowed: false,
  },
  {
    title: 'a new imp owned by the caller',
    grants: [{ scope: 'manage', on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] } }],
    creates: { name: 'new-a', project: null, labels: {} },
    allowed: true,
  },
  {
    title: 'a new imp under a self grant',
    grants: [{ scope: 'manage', on: 'self' }],
    creates: { name: 'new-a', project: null, labels: {} },
    allowed: false,
  },
])('#decide answers create with $title as $allowed', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: row.grants,
    id: { iss: 'host:test', sub: 'token:owner' },
    impId: 'imp-self',
  });

  const target: Target = { on: 'create', creates: row.creates };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now }).allowed).toBe(row.allowed);
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  image: Partial<Extract<Target, { on: 'image' }>>;
  source: ImpKey | null;
  allowed: boolean;
}>([
  {
    title: 'an all grant, which needs no prefix',
    principal: { grants: [{ scope: 'manage', on: 'all' }] },
    image: {},
    source: null,
    allowed: true,
  },
  {
    title: 'a limited caller adding a pinned ref in its prefix',
    principal: {},
    image: {},
    source: null,
    allowed: true,
  },
  {
    title: 'a limited caller with no prefix',
    principal: { imageRefPrefix: null },
    image: {},
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller adding a ref outside its prefix',
    principal: {},
    image: { ref: `docker.io/x/app@sha256:${'a'.repeat(64)}` },
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller adding a tag',
    principal: {},
    image: { ref: 'ghcr.io/org/app:latest' },
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller adding with no ref and no imp',
    principal: {},
    image: { ref: null },
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller adding an image named out of its globs',
    principal: {},
    image: { name: 'prod-img' },
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller adding from an imp it covers',
    principal: {},
    image: { ref: null },
    source: 'dev',
    allowed: true,
  },
  {
    title: 'a limited caller adding from an imp out of reach',
    principal: {},
    image: { ref: null },
    source: 'other',
    allowed: false,
  },
  {
    title: 'a limited caller pinning a held image in its prefix',
    principal: {},
    image: { held: true, ref: 'ghcr.io/org/app:latest' },
    source: null,
    allowed: true,
  },
  {
    title: 'a limited caller pinning a held image outside its prefix',
    principal: {},
    image: { held: true, ref: 'docker.io/x/app:latest' },
    source: null,
    allowed: false,
  },
  {
    title: 'a limited caller pinning an image that is not held',
    principal: {},
    image: { held: true, ref: null },
    source: null,
    allowed: true,
  },
  {
    title: 'a project grant, which has no image names',
    principal: { grants: [{ scope: 'manage', on: { projects: ['shop'] } }] },
    image: {},
    source: null,
    allowed: false,
  },
  {
    title: 'a name grant that also needs a label',
    principal: {
      grants: [{ scope: 'manage', on: { names: ['dev-*'], labels: { team: 'web' } } }],
    },
    image: {},
    source: null,
    allowed: false,
  },
])('#decide answers image with $title as $allowed', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    imageRefPrefix: 'ghcr.io/org/',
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

  expect(decide({ principal, scope: 'manage', target, now: ctx.now }).allowed).toBe(row.allowed);
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  allowed: boolean;
  reason: ForbiddenReason | null;
}>([
  {
    title: 'an all grant, which needs no grantable entry',
    principal: { grants: [{ scope: 'manage', on: 'all' }] },
    allowed: true,
    reason: null,
  },
  {
    title: 'a limited caller with the current generation',
    principal: { grantable: [{ name: 'token', generation: 'g2' }] },
    allowed: true,
    reason: null,
  },
  {
    title: 'a limited caller with a stale generation',
    principal: { grantable: [{ name: 'token', generation: 'g1' }] },
    allowed: false,
    reason: 'not_grantable',
  },
  {
    title: 'a limited caller with no entry',
    principal: {},
    allowed: false,
    reason: 'not_grantable',
  },
  {
    title: 'a limited caller out of reach of the imp',
    principal: {
      grants: [{ scope: 'manage', on: { names: ['prod-*'] } }],
      grantable: [{ name: 'token', generation: 'g2' }],
    },
    allowed: false,
    reason: 'imp_out_of_scope',
  },
  {
    title: 'an oauth caller',
    principal: { kind: 'oauth', grants: [{ scope: 'manage', on: 'all' }] },
    allowed: false,
    reason: null,
  },
  {
    title: 'a service caller',
    principal: { kind: 'service', grants: [{ scope: 'manage', on: 'all' }] },
    allowed: false,
    reason: null,
  },
])('#decide answers grant with $title as $allowed', (row) => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    ...row.principal,
  });

  const target: Target = {
    on: 'grant',
    imps: [ctx.imps.dev],
    secret: { name: 'token', generation: 'g2' },
  };

  const decision = decide({ principal, scope: 'manage', target, now: ctx.now });

  expect({
    allowed: decision.allowed,
    reason: decision.allowed ? null : decision.reason,
  }).toStrictEqual({
    allowed: row.allowed,
    reason: row.reason,
  });
});

test.each([
  {
    title: 'a caller that may grant secrets',
    grantable: [{ name: 'token', generation: 'g1' }],
    allowed: false,
  },
  { title: 'a caller with no grantable secrets', grantable: [], allowed: true },
])('#decide answers a fork or move of an imp for $title as $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grantable: row.grantable });
  const target: Target = { on: 'imps', imps: [ctx.imps.dev], becomes: null, forksOrMoves: true };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now }).allowed).toBe(row.allowed);
});

test.each<{
  title: string;
  principal: Partial<Principal>;
  move: Partial<Extract<Target, { on: 'move' }>>;
  allowed: boolean;
}>([
  { title: 'the ticket peer in an allowed phase', principal: {}, move: {}, allowed: true },
  {
    title: 'a peer that is not the ticket peer',
    principal: {},
    move: { ticketPeer: { iss: 'host:x', sub: 'host:x' } },
    allowed: false,
  },
  {
    title: 'a call the phase does not allow',
    principal: {},
    move: { isAllowedNow: false },
    allowed: false,
  },
  { title: 'an expired ticket', principal: {}, move: { expiresAt: 1_000_000 }, allowed: false },
  {
    title: 'an expired ticket on ask or done',
    principal: {},
    move: { expiresAt: 1_000_000, survivesExpiry: true },
    allowed: true,
  },
  { title: 'an expired principal', principal: { expiresAt: 1_000_000 }, move: {}, allowed: false },
])('#decide answers move with $title as $allowed', (row) => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [], ...row.principal });

  const target: Target = {
    on: 'move',
    peer: { iss: 'host:peer', sub: 'host:peer' },
    ticketPeer: { iss: 'host:peer', sub: 'host:peer' },
    expiresAt: 1_000_010,
    isAllowedNow: true,
    survivesExpiry: false,
    ...row.move,
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now }).allowed).toBe(row.allowed);
});

test('#decide allows a move with no grant and names none', () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [] });

  const target: Target = {
    on: 'move',
    peer: { iss: 'host:peer', sub: 'host:peer' },
    ticketPeer: { iss: 'host:peer', sub: 'host:peer' },
    expiresAt: 1_000_010,
    isAllowedNow: true,
    survivesExpiry: false,
  };

  expect(decide({ principal, scope: 'manage', target, now: ctx.now })).toStrictEqual({
    allowed: true,
    by: null,
  });
});
