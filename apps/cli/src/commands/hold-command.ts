import { procedureOwners } from '@impz/api';
import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { runAction } from '../cli/run-action';
import type { ImpClient } from '../config/create-imp-client';
import { parseDuration } from '../parse/parse-duration';

interface HoldInput {
  readonly name: string;
  readonly seconds: number;
}

export const holdCommand = defineCommand({
  name: 'hold',
  description: 'Keep an imp awake for a while (0 releases)',
  args: {
    name: nameArg,
    duration: { type: 'positional', description: 'e.g. 90s, 15m, 2h', required: true },
  },
  run: (ctx) => {
    if (!Object.hasOwn(procedureOwners, 'imps.hold')) {
      throw new RefusedError('MISSING_FEATURE', 'This impz build does not support hold.');
    }

    return runAction(ctx.extensions.impz, async (client) => {
      const imps: Pick<ImpClient['imps'], 'get'> & {
        readonly hold?: (input: HoldInput) => Promise<Imp>;
      } = client.imps;

      invariant(imps.hold);

      const imp = await imps.hold({
        name: ctx.values.name,
        seconds: parseDuration(ctx.values.duration),
      });

      ctx.extensions.impz.print(
        imp,
        () => `${imp.name} held until ${imp.holdUntil?.toISOString() ?? 'released'}`,
      );
    });
  },
});
