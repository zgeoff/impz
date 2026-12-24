import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildRefused } from '../build-refused';
import { DefinitionSchema } from '../definition-schema';
import type { Definition } from '../definition-schema';
import { FIELD_RULES, PATH_RULES } from '../field-rules';
import type { CopyPath } from '../field-rules';
import type { ImpCopy, Imps, Json, Left, StoredPart } from '../types';
import { requireWritable } from './build-writable-imp';

const COPY_VERSION = 1;
const LeftSchema = z.strictObject({ what: z.string(), why: z.string() });
const PartSchema = z.strictObject({ part: z.string(), value: z.json() });

const CopySchema = z.strictObject({
  version: z.literal(COPY_VERSION),
  path: z.enum(['fork', 'move', 'backup']),
  definition: DefinitionSchema,
  parts: z.array(PartSchema),
  left: z.array(LeftSchema),
});

// Reads an imp and what the features keep about it into a copy, and a copy back from its JSON. It
// reads the parts through the rules alone.
export function createCopies(
  collectParts: () => readonly StoredPart[],
): Pick<Imps, 'exportImp' | 'parseCopy'> {
  const buildCopy = <P extends CopyPath>(
    path: P,
    content: Pick<ImpCopy<P>, 'definition' | 'parts' | 'left'>,
  ): ImpCopy<P> => {
    const known = collectParts();

    return {
      ...content,
      path,
      files: content.parts.flatMap(
        (copied) => known.find((each) => each.name === copied.part)?.files(copied.value) ?? [],
      ),
      toJson: () => ({
        version: COPY_VERSION,
        path,
        definition: content.definition,
        parts: content.parts.map((each) => ({ ...each })),
        left: content.left.map((each) => ({ ...each })),
      }),
    };
  };

  return {
    exportImp: async (trx, writable, path) => {
      const imp = requireWritable(trx, writable);

      invariant(
        !PATH_RULES[path].needsClaim || imp.claim !== null,
        'a copy that leaves its imp behind needs a claim on the imp',
      );

      const parts: { part: string; value: Json }[] = [];
      const left: Left[] = [];

      for (const part of collectParts()) {
        const value = await part.read(trx, imp.id);

        const rule = part.rules[path];

        if (rule === 'silent' || Bun.deepEquals(value, part.initial)) {
          continue;
        }

        if (rule === 'refuse') {
          return buildRefused('PRECONDITION_FAILED', `${imp.name} can't go: ${part.name}`);
        }

        if (rule === 'drop') {
          left.push({ what: part.name, why: 'it stays on the host that the imp leaves' });
          continue;
        }

        parts.push({ part: part.name, value });
      }

      const definition = DefinitionSchema.parse(
        Object.fromEntries(
          Object.entries(FIELD_RULES).map(([field, rules]) => {
            const rule = rules[path];

            return [field, typeof rule === 'object' ? rule.set : getField(imp, field)];
          }),
        ),
      );

      return buildCopy(path, { definition, parts, left });
    },
    parseCopy: (path, json) => {
      const parsed = CopySchema.safeParse(json);

      if (!parsed.success || parsed.data.path !== path) {
        return buildRefused(
          'BAD_REQUEST',
          'this host cannot read the copy of the imp: upgrade this host first',
        );
      }

      const names = new Set(collectParts().map((part) => part.name));

      const parts = parsed.data.parts.filter((each) => names.has(each.part));
      const unknown = parsed.data.parts.filter((each) => !names.has(each.part));

      return buildCopy(path, {
        definition: parsed.data.definition,
        parts,
        left: [
          ...parsed.data.left,
          ...unknown.map((each) => ({ what: each.part, why: 'this host has no such part' })),
        ],
      });
    },
  };
}

function getField(definition: Definition, field: string): unknown {
  return new Map<string, unknown>(Object.entries(definition)).get(field);
}
