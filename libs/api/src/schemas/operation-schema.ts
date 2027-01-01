import * as z from 'zod';
import { PrincipalIdSchema } from './principal-id-schema';

const OperationStateSchema = z.enum([
  'queued',
  'running',
  'parked',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
]);

export type OperationState = z.infer<typeof OperationStateSchema>;

// `code` is one of the API's error codes when impd refused the work, such as RAM_BUDGET_EXCEEDED
const OperationErrorSchema = z.object({ code: z.string(), message: z.string() });

const OperationStepSchema = z.object({
  name: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'unknown']),
  startedAt: z.date().optional(),
  endedAt: z.date().optional(),
  error: OperationErrorSchema.optional(),
});

export type OperationStep = z.infer<typeof OperationStepSchema>;

// The record of work that goes on after the call that asked for it returned. It stays for 30 days
// after the work ends.
export const OperationSchema = z.object({
  id: z.string(),
  kind: z.string(),

  // the imp the work is about, which may be gone
  impID: z.string().nullable(),
  parentID: z.string().nullable(),

  // who asked for the work, null for impd itself
  principal: PrincipalIdSchema.nullable(),
  retryKey: z.string().nullable(),
  state: OperationStateSchema,
  parked: z.object({ why: z.string() }).optional(),
  currentStep: z.string().nullable(),
  steps: z.array(OperationStepSchema),
  result: z.json().nullable(),
  error: OperationErrorSchema.nullable(),
  cancelRequested: z.boolean(),

  // goes up with each change, so a wait can ask for the next one
  revision: z.int().nonnegative(),
  createdAt: z.date(),
  startedAt: z.date().nullable(),
  endedAt: z.date().nullable(),
});

export type Operation = z.infer<typeof OperationSchema>;
