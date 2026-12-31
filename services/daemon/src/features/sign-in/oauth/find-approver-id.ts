// The imp token that approved a grant from before impd moved its grants to the shared OAuth server;
// null for a grant that the owner's passkey approved.
export function findApproverID(approvedBy: string): string | null {
  return approvedBy.startsWith('token:') ? approvedBy.slice('token:'.length) : null;
}
