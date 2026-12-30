import { expect, test } from 'bun:test';
import { callerContract, collectProcedureAccess, findOnlySchema } from '@impz/api';
import { walkProcedureContractsSync } from '@orpc/server';
import * as z from 'zod';
import { collectChangedImps } from './collect-changed-imps';

function setupTest() {
  const procedures = collectProcedureAccess(callerContract);

  const findAccess = (procedure: string) => {
    const access = procedures.find((entry) => entry.path === procedure)?.access;

    return access?.on === 'none' ? null : (access ?? null);
  };

  const run = (procedure: string, input: unknown) =>
    collectChangedImps({ procedure, access: findAccess(procedure), input });

  return { findAccess, run };
}

test('it reports the imp of every call that changes an imp it names', () => {
  const ctx = setupTest();

  const notAnImp = new Set([
    'imps.create',
    'backups.restore',
    'images.build',
    'images.buildStream',
    'images.remove',
    'images.pin',
    'images.unpin',
    'secrets.add',
    'secrets.remove',
    'secrets.refresh',
    'networks.create',
    'networks.remove',
    'tokens.create',
    'tokens.update',
    'tokens.remove',
    'tokens.addKey',
    'tokens.removeKey',
    'auth.client.add',
    'auth.client.update',
    'auth.client.remove',
    'hosts.trust',
    'hosts.untrust',
    'system.copyDatabase',
    'system.fits',
  ]);

  const procedures: { readonly procedure: string; readonly schema: unknown }[] = [];

  walkProcedureContractsSync(callerContract, (contract, path) => {
    const procedure = path.join('.');

    procedures.push({
      procedure,
      schema: findOnlySchema(contract['~orpc'].inputSchemas, procedure),
    });
  });

  const missed = procedures
    .filter((entry) => {
      const access = ctx.findAccess(entry.procedure);

      return (
        (access?.scope === 'exec' || access?.scope === 'manage') &&
        !(access.on === 'any' && access.filter !== undefined)
      );
    })
    .filter((entry) => entry.procedure !== 'imps.remove' && !notAnImp.has(entry.procedure))
    .filter(
      (entry): entry is { readonly procedure: string; readonly schema: z.ZodObject } =>
        entry.schema instanceof z.ZodObject,
    )
    .flatMap((entry) => {
      const named = Object.keys(entry.schema.shape).filter((key) =>
        ['name', 'imp', 'source'].includes(key),
      );

      const input = Object.fromEntries(named.map((key) => [key, `imp-${key}`]));
      const changed = ctx.run(entry.procedure, input);

      return named
        .filter((key) => !changed.includes(`imp-${key}`))
        .map((key) => `${entry.procedure} ${key}`);
    });

  expect(missed).toStrictEqual([]);
});

test.each([['imps.get'], ['imps.policy'], ['imps.remove'], ['sessions.list']])(
  'it reports no imp changed by %s, which a builder may call',
  (procedure) => {
    const ctx = setupTest();

    expect(ctx.run(procedure, { name: 'b' })).toStrictEqual([]);
  },
);

test('it reports the imp a call on one imp changes', () => {
  const ctx = setupTest();

  expect(ctx.run('imps.setPolicy', { name: 'b' })).toStrictEqual(['b']);
});

test('it reports the imp a host-wide call changes by its field', () => {
  const ctx = setupTest();

  expect(ctx.run('images.add', { imp: 'b' })).toStrictEqual(['b']);
});

test('it reports both imps of a fork', () => {
  const ctx = setupTest();

  expect(ctx.run('imps.fork', { source: 'a', name: 'b' })).toStrictEqual(['a', 'b']);
});

test('it reports no imp for a call with no access rule', () => {
  const ctx = setupTest();

  expect(ctx.run('imps.someday', { name: 'b' })).toStrictEqual([]);
});

test('it reports no imp for an input that names none', () => {
  const ctx = setupTest();

  expect(ctx.run('imps.setPolicy', 'b')).toStrictEqual([]);
});
