import { GrantFilterInputSchema, GrantScopeInputSchema } from '@impz/api';
import * as z from 'zod';
import { ScopedGrantFieldsSchema } from '../../platform/secrets/scoped-grant-schema';
import { HasNoProtoKey } from './has-no-proto-key';

const CheckpointSchema = z.strictObject({
  files: z.string().nullable(),
  label: z.string().nullable(),
});

// null for a filter that an older form of the copy held and this impd can't read
const FilteredGrantSchema = z.strictObject({
  secret: z.string(),
  filter: GrantFilterInputSchema.nullable(),
});

const PinSchema = z.strictObject({ name: z.string(), id: z.number() });
const PinsSchema = z.array(PinSchema).readonly().nullable().default(null);

const CopyScopeSchema = ScopedGrantFieldsSchema.extend({
  scope: GrantScopeInputSchema.nullable(),
  filter: GrantFilterInputSchema.nullable(),
  permissions: HasNoProtoKey.pipe(ScopedGrantFieldsSchema.shape.permissions),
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
