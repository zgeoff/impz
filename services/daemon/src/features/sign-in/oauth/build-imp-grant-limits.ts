import type { GrantCheck, GrantLimits } from '@zgeoff/mcp-auth';
import { ImpLimitsSchema } from './imp-limits-schema';
import type { ImpLimits } from './imp-limits-schema';
import { parseConsentImps } from './parse-consent-imps';
import type { HeldGrant } from './pick-grant-check';
import { renderConsentImps } from './render-consent-imps';

// checkGrant reads memory alone: verify runs it on every call.
export function buildImpGrantLimits(
  checkGrant: (grant: HeldGrant) => GrantCheck,
): GrantLimits<ImpLimits> {
  return {
    renderConsentFields: () => renderConsentImps(),
    parseConsentFields: (form) => parseConsentImps(form),
    parseStored: (json) => ImpLimitsSchema.safeParse(json).data ?? null,
    check: (grant) => Promise.resolve(checkGrant(grant)),
  };
}
