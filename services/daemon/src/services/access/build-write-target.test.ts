import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildWriteTarget } from './build-write-target';

function setupTest() {
  const principal = buildMockPrincipal({
    grants: [
      { scope: 'read', on: { projects: ['shop', 'blog'] } },
      { scope: 'manage', on: { projects: ['shop'] } },
    ],
  });

  const imp = buildMockImpRecord({ name: 'pr-142', project: 'shop' });
  const target = buildWriteTarget({ principal, scope: 'manage', reference: 'shop/pr-142' }, imp);

  return { principal, imp, target };
}

test('#buildWriteTarget names the resolved imp and the caller', () => {
  const ctx = setupTest();

  expect(ctx.target).toMatchObject({ kind: 'resolved', imp: ctx.imp, caller: ctx.principal });
});

test('#buildWriteTarget passes an imp the caller may still change after the wait', () => {
  const ctx = setupTest();

  expect(() => {
    ctx.target.checkHeld?.({ principal: ctx.principal, nowMs: 0 }, ctx.imp);
  }).not.toThrow();
});

test('#buildWriteTarget refuses an imp that moved to a project the caller only reads', () => {
  const ctx = setupTest();

  expect(() => {
    ctx.target.checkHeld?.({ principal: ctx.principal, nowMs: 0 }, { ...ctx.imp, project: 'blog' });
  }).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
});

test('#buildWriteTarget hides an imp that moved out of sight, by the reference of the call', () => {
  const ctx = setupTest();

  expect(() => {
    ctx.target.checkHeld?.({ principal: ctx.principal, nowMs: 0 }, { ...ctx.imp, project: 'ops' });
  }).toThrow(expect.objectContaining({ code: 'NOT_FOUND', message: 'imp shop/pr-142 not found' }));
});

test('#buildWriteTarget decides on the rights the caller has after the wait', () => {
  const ctx = setupTest();

  const narrowed = buildMockPrincipal({
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
  });

  expect(() => {
    ctx.target.checkHeld?.({ principal: narrowed, nowMs: 0 }, ctx.imp);
  }).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
});
