import type { Imp as View } from '@impz/api';
import type { PublicPart } from '@impz/api/public';
import { toTagged } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpID } from '../core/tables/types';
import type { Imp } from '../core/write-imp/imp';
import { readShares } from '../platform/process/read-shares';
import type { ApiPart, PartCaller } from './types';

export function makeImpFieldReader(
  declarations: Readonly<Record<string, PublicPart>>,
  parts: readonly ApiPart[],
  clock: Pick<Clock, 'now' | 'schedule'>,
) {
  const readers = parts.flatMap((part) => {
    const reader = part.impFields;

    if (!reader || reader.read === 'presented') {
      return [];
    }

    const read = reader.read;
    const name = part.name;
    const fields = declarations[name]?.impFields;

    invariant(fields);

    const schema = z.strictObject(fields);

    return [
      {
        name,
        read: async (imps: readonly Imp[], caller: PartCaller | null, ids: ReadonlySet<string>) => {
          const rows =
            caller === null
              ? await reader.readEvent?.(Array.from(ids, (id) => toTagged<ImpID>(id)))
              : await read(imps, caller);

          const checked = new Map<string, object>();

          await Promise.all(
            [...(rows ?? [])].map(async ([id, value]) => {
              invariant(ids.has(id), `Unknown imp ${id} from ${name}`);

              invariant(
                Object.keys(value).every((key) => Object.hasOwn(fields, key)),
                `Unexpected field from ${name} for ${id}`,
              );

              const parsed = await schema.parseAsync(value);

              checked.set(id, parsed);
            }),
          );

          return checked;
        },
      },
    ];
  });

  if (readers.length === 0) {
    return null;
  }

  const keys = readers.flatMap((reader) => Object.keys(declarations[reader.name]?.impFields ?? {}));

  return async (views: View[], imps: readonly Imp[], caller: PartCaller | null) => {
    const visible = imps.filter((imp) => imp.claim?.isHidden !== true);

    if (caller !== null && visible.length === 0) {
      return [];
    }

    const ids = new Set<string>((caller === null ? views : visible).map((imp) => imp.id));

    const shares = await readShares(
      clock,
      readers.map((reader) => ({
        name: reader.name,
        read: () => reader.read(visible, caller, ids),
      })),
    );

    const results: View[] = [];

    for (const view of views) {
      if (!ids.has(view.id)) {
        continue;
      }

      const result = { ...view };

      if (caller === null) {
        for (const key of keys) {
          Reflect.deleteProperty(result, key);
        }
      }

      for (const fields of shares.values) {
        Object.assign(result, fields.get(view.id));
      }

      if (shares.missing.length > 0) {
        result.missing = [...new Set([...(view.missing ?? []), ...shares.missing])];
      }

      results.push(result);
    }

    return results;
  };
}
