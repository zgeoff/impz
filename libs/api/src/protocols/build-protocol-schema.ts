import { ProcedureContract, getAsyncIteratorObjectSchemasDetails } from '@orpc/contract';
import type { AnySchema } from '@orpc/contract';
import * as z from 'zod';
import { findOnlySchema } from '../contract/find-only-schema';
import { impContract } from '../contract/imp-contract';
import { IMP_ERROR_STATUS_MAP } from '../contract/imp-error-status-map';
import { IMP_ERRORS } from '../contract/imp-errors';
import { publicParts } from '../generated/public-parts';
import {
  BUILD_CONTEXT_PATH,
  BuildContextErrorSchema,
  BuildContextQuerySchema,
  BuildContextUploadSchema,
} from './build-context-query-schema';
import {
  EXEC_CHANNELS,
  EXEC_CLOSE_RESTARTING,
  EXEC_MAX_STDIN_FRAME_BYTES,
  EXEC_PATH,
  EXEC_STDIN_WINDOW_BYTES,
  EXEC_STDOUT_WINDOW_BYTES,
  EXEC_TICKET_PARAM,
  ExecClientMessageSchema,
  ExecServerMessageSchema,
} from './exec-client-message-schema';
import {
  TUNNEL_CLOSE_LOST,
  TUNNEL_CLOSE_NORMAL,
  TUNNEL_CLOSE_PROTOCOL,
  TUNNEL_CLOSE_RESTARTING,
  TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_PATH,
  TUNNEL_WINDOW_BYTES,
  TunnelClientMessageSchema,
  TunnelServerMessageSchema,
} from './tunnel-client-message-schema';

const JsonSchemaSchema = z.record(z.string(), z.unknown()).readonly();
const MessageDirectionSchema = z.enum(['toServer', 'toClient']);

const ProcedureSchemaSchema = z
  .object({
    input: JsonSchemaSchema,
    output: JsonSchemaSchema,

    stream: z.boolean(),
  })
  .readonly();

const MessageSchemaSchema = z
  .object({ direction: MessageDirectionSchema, schema: JsonSchemaSchema })
  .readonly();

const ErrorSchemaSchema = z
  .object({
    // Null for a common oRPC code, whose status oRPC fixes.
    status: z.number().nullable(),
    data: JsonSchemaSchema,
  })
  .readonly();

export const ProtocolSchemaSchema = z
  .object({
    procedures: z.record(z.string(), ProcedureSchemaSchema).readonly(),
    messages: z.record(z.string(), MessageSchemaSchema).readonly(),
    errors: z.record(z.string(), ErrorSchemaSchema).readonly(),
    constants: z.record(z.string(), z.unknown()).readonly(),
  })
  .readonly();

export type ProtocolSchema = z.infer<typeof ProtocolSchemaSchema>;

export function buildProtocolSchema(): ProtocolSchema {
  const commands = Object.hasOwn(publicParts, 'commands');

  return {
    procedures: collectProtocolProcedures(),
    messages: {
      ...(commands && {
        'exec.client': toMessage('toServer', ExecClientMessageSchema),
        'exec.server': toMessage('toClient', ExecServerMessageSchema),
      }),
      'tunnel.client': toMessage('toServer', TunnelClientMessageSchema),
      'tunnel.server': toMessage('toClient', TunnelServerMessageSchema),
      'buildContext.query': toMessage('toServer', BuildContextQuerySchema),
      'buildContext.upload': toMessage('toClient', BuildContextUploadSchema),
      'buildContext.error': toMessage('toClient', BuildContextErrorSchema),
    },
    errors: Object.fromEntries(
      Object.entries(IMP_ERRORS).map(([code, error]) => {
        const status = IMP_ERROR_STATUS_MAP[code] ?? null;
        const data = 'data' in error ? error.data : undefined;

        return [code, { status, data: buildJsonSchema(data, 'output') }];
      }),
    ),
    constants: {
      ...(commands && {
        EXEC_PATH,
        EXEC_TICKET_PARAM,
        EXEC_CLOSE_RESTARTING,
        EXEC_CHANNELS,
        EXEC_STDIN_WINDOW_BYTES,
        EXEC_MAX_STDIN_FRAME_BYTES,
        EXEC_STDOUT_WINDOW_BYTES,
      }),
      BUILD_CONTEXT_PATH,
      TUNNEL_PATH,
      TUNNEL_CLOSE_NORMAL,
      TUNNEL_CLOSE_PROTOCOL,
      TUNNEL_CLOSE_RESTARTING,
      TUNNEL_CLOSE_LOST,
      TUNNEL_WINDOW_BYTES,
      TUNNEL_MAX_FRAME_BYTES,
    },
  };
}

type ProcedureSchema = z.infer<typeof ProcedureSchemaSchema>;

// the calls of a part that keep their published place among those of another group, each list with
// the call that it comes before
const SHARED_GROUP_CALLS: readonly (readonly [before: string, paths: readonly string[]])[] = [
  ['imps.hold', ['imps.fork']],
  ['imps.expose', ['imps.policy', 'imps.setPolicy']],
];

function collectProtocolProcedures(): Record<string, ProcedureSchema> {
  const registered = new Map<string, unknown>(Object.entries(impContract));

  // The API comparison reads the serialized schema by line. Keep the published group positions.
  const order = new Map([
    [
      'tokens',
      [
        'imps',
        'operations',
        'moves',
        'checkpoints',
        'backups',
        'images',
        'exec',
        'sessions',
        'services',
        'files',
        'secrets',
        'networks',
        'audit',
        'events',
        'system',
        'identity',
        'auth',
      ],
    ],
    ['leases', ['hosts']],
  ]);

  // the calls that two parts share a group for, with the calls that come last in it
  for (const [name, last] of [
    ['images', 'build'],
    ['audit', 'calls'],
  ] as const) {
    const group = registered.get(name);

    // a render without the group's parts has no such group
    if (typeof group === 'object' && group !== null) {
      const calls = Object.entries(group).toSorted(
        ([one], [other]) => Number(one.startsWith(last)) - Number(other.startsWith(last)),
      );

      registered.set(name, Object.fromEntries(calls));
    }
  }

  const groups = new Map<string, unknown>();

  for (const [name, group] of registered) {
    for (const earlier of order.get(name) ?? []) {
      const selected = registered.get(earlier);

      if (selected !== undefined) {
        groups.set(earlier, selected);
      }
    }

    groups.set(name, group);
  }

  const procedures = collectProcedures(Object.fromEntries(groups), []);
  let ordered = Object.keys(procedures);

  for (const [before, moved] of SHARED_GROUP_CALLS) {
    const rest = ordered.filter((path) => !moved.includes(path));

    ordered = rest.toSpliced(rest.indexOf(before), 0, ...moved);
  }

  return Object.fromEntries(
    ordered.flatMap((path) => {
      const schema = procedures[path];

      return schema === undefined ? [] : [[path, schema] as const];
    }),
  );
}

function collectProcedures(
  node: unknown,
  path: readonly string[],
): Record<string, ProcedureSchema> {
  if (node instanceof ProcedureContract) {
    const procedure = path.join('.');
    const definition = node['~orpc'];
    const outputSchema = findOnlySchema(definition.outputSchemas, procedure);
    const events = getAsyncIteratorObjectSchemasDetails(definition.outputSchemas);

    const output =
      events === undefined ? outputSchema : findOnlySchema(events.yieldSchemas, procedure);

    return {
      [procedure]: {
        input: buildInputSchema(findOnlySchema(definition.inputSchemas, procedure)),
        output: buildJsonSchema(output, 'output'),
        stream: events !== undefined,
      },
    };
  }

  if (typeof node !== 'object' || node === null) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(node).flatMap(([key, child]) =>
      Object.entries(collectProcedures(child, [...path, key])),
    ),
  );
}

type JsonSchema = z.infer<typeof JsonSchemaSchema>;

// JSON Schema cannot say that a call may send no input, and a procedure with no input schema
// renders as `{}`, so an input schema that accepts none says so in a key of its own.
function buildInputSchema(schema: AnySchema | undefined): JsonSchema {
  const json = buildJsonSchema(schema, 'input');

  return schema instanceof z.ZodType && schema.safeParse(undefined).success
    ? { ...json, 'x-optional': true }
    : json;
}

// oRPC's serializer carries a Date as itself, and JSON Schema cannot express
// a custom type or a transform.
function buildJsonSchema(schema: unknown, io: 'input' | 'output'): JsonSchema {
  if (schema === undefined) {
    return {};
  }

  if (!(schema instanceof z.ZodType)) {
    throw new TypeError('the protocol schema reads zod schemas only');
  }

  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
    override: (context) => {
      const zodSchema = context.zodSchema;

      if (zodSchema instanceof z.ZodDate) {
        context.jsonSchema.type = 'string';
        context.jsonSchema.format = 'date-time';
      } else if (zodSchema instanceof z.ZodCustom) {
        context.jsonSchema['x-unrepresentable'] = 'custom';
      } else if (zodSchema instanceof z.ZodTransform) {
        context.jsonSchema['x-unrepresentable'] = 'transform';
      } else if (zodSchema instanceof z.ZodUndefined) {
        context.jsonSchema.not = {};
      }
    },
  });

  return json;
}

export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

type MessageSchema = z.infer<typeof MessageSchemaSchema>;

// A message on the wire is what its reader parses, so it is the schema's input.
function toMessage(direction: MessageDirection, schema: unknown): MessageSchema {
  return { direction, schema: buildJsonSchema(schema, 'input') };
}
