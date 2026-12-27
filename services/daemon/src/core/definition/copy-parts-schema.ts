import { GrantFilterInputSchema, GrantScopeInputSchema } from '@impz/api';
import * as z from 'zod';
import { ScopedGrantSchema } from '../../platform/secrets/scoped-grant-schema';
import { HasNoProtoKey } from './has-no-proto-key';

const CheckpointSchema = z.strictObject({
  files: z.string().nullable(),
  label: z.string().nullable(),
});

const FilteredGrantSchema = z.strictObject({ secret: z.string(), filter: GrantFilterInputSchema });
const ScopedSchema = ScopedGrantSchema.unwrap();
const PinSchema = z.strictObject({ name: z.string(), id: z.number() });
const PinsSchema = z.array(PinSchema).readonly().nullable().default(null);

const CopyScopeSchema = ScopedSchema.extend({
  scope: GrantScopeInputSchema.nullable(),
  filter: GrantFilterInputSchema.nullable(),
  permissions: HasNoProtoKey.pipe(ScopedSchema.shape.permissions),
  repoPins: PinsSchema,
}).strict();

const NamesSchema = z.array(z.string()).readonly();

const GrantsSchema = z.strictObject({
  grants: NamesSchema,
  filteredGrants: z.array(FilteredGrantSchema).readonly(),
  scopedGrants: z.array(CopyScopeSchema).readonly(),
});

const PolicySchema = z.strictObject({
  mode: z.string(),
  allow: NamesSchema,
  networks: NamesSchema,
});

export const CopyPartsSchema = z.strictObject({
  checkpoints: z
    .strictObject({ list: z.array(CheckpointSchema).readonly(), pins: z.int().nonnegative() })
    .optional(),
  grants: GrantsSchema.optional(),
  'network-policy': PolicySchema.optional(),
  leases: z.int().nonnegative().optional(),
});
