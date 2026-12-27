import { toTagged } from '@zgeoff/std';
import * as z from 'zod';
import type { FilesID, Json } from '../tables/types';
import type { Definition } from '../write-imp/imp';
import { DefinitionSchema } from './definition-schema';
import type { CopyPath } from './field-rules';
import type { CopyParts, Left } from './types';

const impCopy = Symbol('ImpCopy');

export interface ImpCopy<P extends CopyPath> {
  readonly [impCopy]: true;
  readonly path: P;
  readonly definition: Definition;
  readonly parts: CopyParts;
  readonly left: readonly Left[];
  readonly files: readonly FilesID[];
  readonly toJson: () => Json;
}

export function exportImp<P extends CopyPath, Parts extends CopyParts>(
  path: P,
  source: Definition,
  parts: Parts,
  left: readonly Left[] = [],
): ImpCopy<P> & { readonly parts: Parts } {
  const definition = DefinitionSchema.parse(source);
  const saved = structuredClone({ version: 1, path, definition, parts, left });

  const files =
    saved.parts.checkpoints?.list.flatMap((checkpoint) =>
      checkpoint.files === null ? [] : [toTagged<FilesID>(checkpoint.files)],
    ) ?? [];

  return {
    [impCopy]: true,
    path,
    definition,
    parts: saved.parts,
    files,
    left: saved.left,
    toJson: () => z.json().parse(saved),
  };
}
