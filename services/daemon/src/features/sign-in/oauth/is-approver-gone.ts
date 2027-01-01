import type { GrantView } from '@zgeoff/mcp-auth';
import type { Tokens } from '../types';
import { findApproverID } from './find-approver-id';

export function isApproverGone(
  grant: Pick<GrantView, 'approvedBy'>,
  tokens: Pick<Tokens, 'findById'>,
): boolean {
  const tokenID = findApproverID(grant.approvedBy);

  return tokenID !== null && tokens.findById(tokenID) === null;
}
