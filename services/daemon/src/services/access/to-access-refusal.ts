import * as z from 'zod';
import { buildRefused } from '../../core/tables/refused';
import type { Decision } from '../../platform/caller/types';

export function toAccessRefusal(decision: Decision) {
  return decision.allowed
    ? null
    : buildRefused('FORBIDDEN', decision.message, {
        reason: decision.reason,
        closest: z.json().parse(decision.closest),
      });
}
