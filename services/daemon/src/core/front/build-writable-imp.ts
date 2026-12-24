import invariant from 'tiny-invariant';
import { WRITABLE } from '../constants';
import type { Imp, Trx, WritableImp } from '../types';

const proofs = new WeakMap<WritableImp, Trx>();

export function buildWritableImp(trx: Trx, imp: Imp): WritableImp {
  const writable: WritableImp = { ...imp, [WRITABLE]: true };

  proofs.set(writable, trx);

  return writable;
}

export function requireWritable(trx: Trx, imp: WritableImp): WritableImp {
  invariant(proofs.get(imp) === trx, 'the imp was made writable in another transaction');

  return imp;
}
