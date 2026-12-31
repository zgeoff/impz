import type { GrantLimits } from '@zgeoff/mcp-auth';
import type { Principal } from '../../../platform/caller/types';
import { findApproverID } from './find-approver-id';
import { ImpLimitsSchema } from './imp-limits-schema';
import type { ImpLimits } from './imp-limits-schema';
import { parseConsentImps } from './parse-consent-imps';
import { pickGrantCheck } from './pick-grant-check';
import { renderConsentImps } from './render-consent-imps';

interface ImpGrantLimitsDeps {
  // In memory: verify runs the check on every call.
  readonly findToken: (id: string) => Principal | null;
}

export function buildImpGrantLimits(deps: Readonly<ImpGrantLimitsDeps>): GrantLimits<ImpLimits> {
  return {
    renderConsentFields: () => renderConsentImps(),
    parseConsentFields: (form) => parseConsentImps(form),
    parseStored: (json) => ImpLimitsSchema.safeParse(json).data ?? null,
    check: (grant) => {
      const tokenID = findApproverID(grant.approvedBy);
      const approver = tokenID === null ? null : deps.findToken(tokenID);

      return Promise.resolve(pickGrantCheck(grant, approver));
    },
  };
}
