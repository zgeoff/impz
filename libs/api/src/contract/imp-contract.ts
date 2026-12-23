import { callerContract } from './caller-contract';
import { sessionContract } from './session-contract';

export const impContract = {
  ...callerContract,
  ...sessionContract,

  // both halves have an auth group
  auth: { ...callerContract.auth, ...sessionContract.auth },
};

export type ImpContract = typeof impContract;
