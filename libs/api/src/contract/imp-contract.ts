import { callerContract } from '../generated/caller-contract';
import { sessionContract } from './session-contract';

export const impContract = {
  ...callerContract,

  // the caller half has an auth group too, which a spread of the session half would replace
  auth: { ...callerContract.auth, ...sessionContract.auth },
};

export type CallerContract = typeof callerContract;

export type ImpContract = typeof impContract;
