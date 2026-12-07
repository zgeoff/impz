import type { AnyMetaPlugin } from '@orpc/contract';
import type { ProcedureMeta } from './contract-base';

// oRPC's own meta helper nests each value under a name, and the readers of a procedure's access
// parse `access` at the top level of its meta.
export function accessMeta(value: Readonly<ProcedureMeta>): AnyMetaPlugin {
  return { name: 'impz/access', init: (meta) => ({ ...meta, ...value }) };
}
