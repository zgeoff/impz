import * as z from 'zod';
import { ScopeSchema } from './scope-schema';

const FieldsSchema = z.array(z.string()).readonly();
const NoSessionAccessSchema = z.object({ on: z.literal('none') });

const HostAccessSchema = z.object({
  scope: ScopeSchema,
  on: z.literal('host'),
  audit: z.union([z.literal(false), z.literal('refusals')]).optional(),
});

const ImpAccessSchema = z.object({
  scope: ScopeSchema,
  on: z.literal('imp'),
  fields: FieldsSchema,
  isCopied: z.literal(true).optional(),
  audit: z.union([z.literal(false), z.literal('refusals')]).optional(),
});

const CreateAccessSchema = z.object({
  scope: z.literal('manage'),
  on: z.literal('create'),
  audit: z.union([z.literal(false), z.literal('refusals')]).optional(),
});

const GrantAccessSchema = z.object({
  scope: ScopeSchema,
  on: z.literal('grant'),
  fields: FieldsSchema,
  secretField: z.string(),
  audit: z.literal(false).optional(),
});

const ImageAccessSchema = z.object({
  scope: ScopeSchema,
  on: z.literal('image'),
  held: z.literal(true).optional(),
  audit: z.union([z.literal(false), z.literal('refusals')]).optional(),
});

const AnyAccessSchema = z.object({
  scope: ScopeSchema,
  on: z.literal('any'),
  filter: z.literal('name').optional(),
  audit: z.literal(false).optional(),
});

export const ProcedureAccessSchema = z.discriminatedUnion('on', [
  NoSessionAccessSchema,
  HostAccessSchema,
  ImpAccessSchema,
  CreateAccessSchema,
  GrantAccessSchema,
  ImageAccessSchema,
  AnyAccessSchema,
]);

export type ProcedureAccess = z.infer<typeof ProcedureAccessSchema>;

export type CallerAccess = Exclude<ProcedureAccess, { readonly on: 'none' }>;

export interface ProcedureMeta {
  readonly access?: ProcedureAccess;
}
