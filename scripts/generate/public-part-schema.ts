import type {
  ProcedureRules,
  PublicPart,
  PublicProcedure,
  PublicProcedures,
} from '@impz/api/public';
import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

const name = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/u)
  .refine((value) => !Object.hasOwn(Object.prototype, value) && value !== 'then');

const code = z.string().regex(/^[A-Z][A-Z0-9_]*$/u);
const codes = z.array(code);
const scope = z.enum(['read', 'exec', 'manage']);
const fields = z.array(name).nonempty();
const audit = z.union([z.literal(false), z.literal('refusals')]).exactOptional();
const duration = z.int().positive();
const unaudited = z.literal(false).exactOptional();
const copied = z.literal(true).exactOptional();

const access = z.union([
  z.strictObject({ on: z.literal('none') }),
  z.strictObject({ on: z.literal('host'), scope, audit }),
  z.strictObject({ on: z.literal('image'), scope, audit, held: z.literal(true).exactOptional() }),
  z.strictObject({ on: z.literal('create'), scope: z.literal('manage'), audit }),
  z.strictObject({ on: z.literal('any'), scope, audit: unaudited }),
  z.strictObject({
    on: z.literal('any'),
    scope: z.enum(['read', 'exec']),
    filter: z.literal('name'),
    audit: z.literal(false),
  }),
  z.strictObject({
    on: z.literal('imp'),
    scope,
    fields,
    audit,
    isCopied: copied,
  }),
  z.strictObject({
    on: z.literal('grant'),
    scope: z.literal('manage'),
    fields,
    secretField: name,
    audit: unaudited,
  }),
]);

const may = z.array(z.enum(['start', 'stop'])).exactOptional();

const rules: z.ZodType<ProcedureRules> = z.strictObject({
  access,
  refusals: codes,
  may,
  answersWithin: z
    .union([z.strictObject({ seconds: duration }), z.strictObject({ hours: duration })])
    .nullable(),
  whenCallerLeaves: z.enum(['goes on', 'ends']),
  canRepeat: z.union([z.boolean(), z.literal('with a key')]),
  onClaimedImp: z.enum(['refused', 'answers', 'names no imp']),
});

const schema = z.instanceof(z.ZodType);

const standard = z.custom<Exclude<PublicProcedure['output'], 'imp'>>(
  (value) =>
    isRecord(value) &&
    isRecord(value['~standard']) &&
    value['~standard']['version'] === 1 &&
    typeof value['~standard']['vendor'] === 'string' &&
    typeof value['~standard']['validate'] === 'function',
);

const procedure = z.strictObject({
  rules,
  input: schema,
  output: z.union([standard, z.literal('imp')]),
});

const procedures: z.ZodType<PublicProcedures> = z.lazy(() =>
  z.record(name, z.union([procedure, procedures])),
);

const error = z.strictObject({
  status: z.int().min(400).max(599),
  message: z.string().min(1),
  data: schema.exactOptional(),
  tailor: z.literal(true).exactOptional(),
});

const hooks = z.strictObject({ start: codes.exactOptional(), stop: codes.exactOptional() });
const field = z.union([z.instanceof(z.ZodOptional), z.instanceof(z.ZodExactOptional)]);

export const PublicPartSchema: z.ZodType<PublicPart> = z.strictObject({
  procedures: procedures.exactOptional(),
  errors: z.record(code, error).exactOptional(),
  flags: z.record(name, z.string().trim().min(1)).exactOptional(),
  impFields: z.record(name, field).exactOptional(),
  claimCodes: codes.exactOptional(),
  hookCodes: hooks.exactOptional(),
});
