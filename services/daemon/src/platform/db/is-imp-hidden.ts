import type { ImpRecord } from './list-imps';

// whether every caller is told that there is no such imp, such as while a move brings it in
export function isImpHidden(imp: Readonly<Pick<ImpRecord, 'claim' | 'moveState'>>): boolean {
  return imp.claim?.isHidden === true || imp.moveState === 'receiving' || imp.moveState === 'moved';
}
