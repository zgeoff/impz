import * as z from 'zod';
import { buildRefused } from '../../core/build-refused';
import { definePart } from '../../core/define-part';
import { isRefused } from '../../core/is-refused';
import type { Core, Feature } from '../../core/types';

const CheckpointsSchema = z.array(
  z.strictObject({ files: z.string(), label: z.string().nullable() }),
);

type TravellingCheckpoints = z.infer<typeof CheckpointsSchema>;

// The checkpoints of an imp: saved files that the imp's own holder keeps, each with its label
export function createCheckpoints(needs: Pick<Core, 'files' | 'openHolds'>): Feature {
  const holds = needs.openHolds('checkpoints');

  return {
    name: 'checkpoints',
    part: definePart<TravellingCheckpoints>({
      name: 'checkpoints',
      initial: [],
      parse: (value) => {
        const parsed = CheckpointsSchema.safeParse(value);

        return parsed.success
          ? parsed.data
          : buildRefused('BAD_REQUEST', 'the checkpoints of the copy cannot be read');
      },
      files: (value) => value.map((one) => one.files),
      read: async (trx, id) => {
        const holder = holds.buildHolder(id);

        const listed = await needs.files.listFiles({ holder, kind: 'checkpoint' }, trx);

        return listed.map((files) => ({
          files: files.id,
          label: files.holds.find((hold) => hold.holder === holder)?.label ?? null,
        }));
      },
      write: async (trx, imp, value) => {
        const holder = holds.buildHolder(imp.id);

        for (const one of value) {
          const held = await needs.files.holdFiles(trx, one.files, {
            holder,
            ...(one.label !== null && { label: one.label }),
          });

          if (isRefused(held)) {
            return held;
          }
        }

        return [];
      },
      rules: { fork: 'silent', move: 'carry', backup: 'carry' },
    }),
  };
}
