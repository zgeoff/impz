import { expect, expectTypeOf, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { runKillTrial } from '../../test-utils/platform/run-kill-trial';
import { buildRefused, isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import type { OpenClaims } from '../write-imp/claim';

test('it requires recovery to register a claim owner', () => {
  expectTypeOf<{ readonly feature: string }>().not.toExtend<Parameters<OpenClaims>[0]>();
});

test.each([
  { write: 'set', stopAt: 1, key: null, hidden: false },
  { write: 'set', stopAt: 2, key: 'next', hidden: true },
  { write: 'replace', stopAt: 1, key: 'first', hidden: false },
  { write: 'replace', stopAt: 2, key: 'next', hidden: true },
  { write: 'end', stopAt: 1, key: 'first', hidden: false },
  { write: 'end', stopAt: 2, key: null, hidden: false },
] as const)(
  'it recovers the committed claim after a kill at $write commit point $stopAt',
  async (row) => {
    const trial = await runKillTrial({
      stopAt: row.stopAt,
      arrange: async (ctx) => {
        await ctx.createTestImage('ubuntu');

        const imp = await createReadyImp(ctx.client, { name: 'fern' });

        const id = toTagged<ImpID>(imp.id);
        const core = ctx.impd.tableCore;
        const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

        const first = {
          token: owner.buildToken('first'),
          refusal: buildRefused('MOVING', 'The first operation holds this imp.'),
          ownerMay: 'keep',
          isHidden: false,
        } as const;

        const next = {
          token: owner.buildToken('next'),
          refusal: buildRefused('MOVING', 'The next operation holds this imp.'),
          ownerMay: 'keep',
          isHidden: true,
        } as const;

        const claim = (value: typeof first | typeof next) =>
          ctx.imps.withImpId(imp.id, async (held) => {
            invariant(held);

            const result = await core.transact((trx) =>
              core.imps.claimImp(trx, held, 'impd', value),
            );

            invariant(!isRefused(result));
          });

        if (row.write !== 'set') {
          await claim(first);
        }

        const ask = { id, by: 'impd', token: first.token } as const;

        return {
          run: () => {
            if (row.write === 'set') {
              return claim(next);
            }

            const replacement = row.write === 'end' ? null : next;

            return core.transact((trx) => core.imps.writeImp(trx, ask, { claim: replacement }));
          },
          read: async () => {
            const restarted = ctx.impd.tableCore;

            const [current] = await restarted.imps.listImps('all');
            const shown = await restarted.imps.listImps('shown');

            invariant(current);

            return {
              id: current.id,
              key: owner.readKey(current),
              state: current.state,
              shown: shown.map((visible) => visible.id),
              expectedID: id,
            };
          },
        };
      },
    });

    expect(trial).toStrictEqual({
      killed: true,
      trace: (
        [
          { kind: 'commit', moment: 'before' },
          { kind: 'commit', moment: 'after' },
        ] as const
      ).slice(0, row.stopAt),
      result: {
        id: expect.any(String),
        expectedID: trial.result.id,
        key: row.key,
        state: 'running',
        shown: row.hidden ? [] : [trial.result.id],
      },
    });
  },
);
