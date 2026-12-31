import type { GrantView } from '@zgeoff/mcp-auth';
import type { TokenStore } from '../../../services/access/auth/token-store';
import { findApproverID } from './find-approver-id';

export function isApproverGone(
  grant: Pick<GrantView, 'approvedBy'>,
  tokens: Pick<TokenStore, 'findById'>,
): boolean {
  const tokenID = findApproverID(grant.approvedBy);

  return tokenID !== null && tokens.findById(tokenID) === null;
}
