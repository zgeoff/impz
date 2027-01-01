import { expect, test } from 'bun:test';
import { ProtocolSchemaSchema, buildProtocolSchema } from './build-protocol-schema';

test('it renders a procedure under its RPC path as JSON Schema', () => {
  expect(buildProtocolSchema().procedures['imps.remove']).toMatchInlineSnapshot(`
    {
      "input": {
        "additionalProperties": false,
        "properties": {
          "id": {
            "pattern": "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
            "type": "string",
          },
          "name": {
            "type": "string",
          },
          "waitSeconds": {
            "maximum": 25,
            "minimum": 0,
            "type": "number",
          },
        },
        "required": [
          "name",
        ],
        "type": "object",
      },
      "output": {
        "additionalProperties": false,
        "properties": {
          "error": {
            "anyOf": [
              {
                "additionalProperties": false,
                "properties": {
                  "code": {
                    "type": "string",
                  },
                  "message": {
                    "type": "string",
                  },
                },
                "required": [
                  "code",
                  "message",
                ],
                "type": "object",
              },
              {
                "type": "null",
              },
            ],
          },
          "operationID": {
            "type": [
              "string",
              "null",
            ],
          },
          "result": {
            "type": "null",
          },
          "state": {
            "enum": [
              "running",
              "parked",
              "succeeded",
              "failed",
              "cancelled",
            ],
            "type": "string",
          },
        },
        "required": [
          "operationID",
          "state",
          "result",
          "error",
        ],
        "type": "object",
      },
      "stream": false,
    }
  `);
});

test('it gives an event-iterator procedure the schema of each event', () => {
  const procedure = buildProtocolSchema().procedures['images.addStream'];

  expect(procedure?.stream).toBe(true);
  expect(procedure?.output['oneOf']).toBeArrayOfSize(3);
});

test.each([
  [
    'images.unalias',
    ['images.build', 'images.buildStream', 'images.builds', 'exec.ticket', 'sessions.list'],
  ],
  ['services.logs', ['files.write', 'files.remove', 'secrets.add']],
  [
    'auth.logout',
    [
      'tokens.list',
      'tokens.create',
      'tokens.update',
      'tokens.remove',
      'tokens.addKey',
      'tokens.removeKey',
      'tokens.whoami',
      'hosts.readKey',
    ],
  ],
] as const)('it preserves the published procedure order after %s', (previous, next) => {
  const procedures = Object.keys(buildProtocolSchema().procedures);
  const index = procedures.indexOf(previous);

  expect(procedures.slice(index, index + next.length + 1)).toStrictEqual([previous, ...next]);
});

test('it marks a procedure with a single answer as no stream', () => {
  expect(buildProtocolSchema().procedures['imps.get']?.stream).toBe(false);
});

test('it renders a date in an output as a date-time string', () => {
  const output = buildProtocolSchema().procedures['imps.get']?.output;

  expect(output?.['properties']).toMatchObject({
    createdAt: { type: 'string', format: 'date-time' },
  });
});

test('it tags a type that JSON Schema cannot express', () => {
  const output = buildProtocolSchema().procedures['sessions.readLog']?.output;

  expect(output?.['properties']).toMatchObject({ data: { 'x-unrepresentable': 'custom' } });
});

test('it marks an input that a call may leave out as optional', () => {
  const input = buildProtocolSchema().procedures['operations.list']?.input;

  expect(input?.['x-optional']).toBe(true);
});

test('it leaves the optional mark off an input that a call must send', () => {
  const input = buildProtocolSchema().procedures['imps.get']?.input;

  expect(input).not.toContainKey('x-optional');
});

test('it renders a procedure that takes no input as an empty object that a call may leave out', () => {
  expect(buildProtocolSchema().procedures['system.info']?.input).toStrictEqual({
    additionalProperties: false,
    properties: {},
    type: 'object',
    'x-optional': true,
  });
});

test('it renders a property that must stay absent as a schema nothing matches', () => {
  const input = buildProtocolSchema().procedures['secrets.add']?.input;

  expect(input?.['oneOf']).toPartiallyContain({
    properties: expect.objectContaining({ kind: { not: {} } }),
  });
});

test('it reads each stream message in the direction it travels', () => {
  const messages = buildProtocolSchema().messages;

  expect(
    Object.fromEntries(
      Object.entries(messages).map(([name, message]) => [name, message.direction]),
    ),
  ).toStrictEqual({
    'exec.client': 'toServer',
    'exec.server': 'toClient',
    'tunnel.client': 'toServer',
    'tunnel.server': 'toClient',
    'buildContext.query': 'toServer',
    'buildContext.upload': 'toClient',
    'buildContext.error': 'toClient',
  });
});

test('it keeps a custom error status and leaves a common code to oRPC', () => {
  const errors = buildProtocolSchema().errors;

  expect(errors['INVALID_STATE']?.status).toBe(409);
  expect(errors['NOT_FOUND']?.status).toBeNull();
});

test('it lists the wire constants', () => {
  expect(buildProtocolSchema().constants).toMatchObject({
    EXEC_PATH: '/exec',
    TUNNEL_PATH: '/tunnel',
    BUILD_CONTEXT_PATH: '/images/build-context',
  });
});

test('it builds a schema that its own parser accepts', () => {
  const schema = buildProtocolSchema();

  expect(ProtocolSchemaSchema.parse(schema)).toStrictEqual(schema);
});

test('it parses a protocol schema with no entries', () => {
  const payload = { procedures: {}, messages: {}, errors: {}, constants: {} };

  expect(ProtocolSchemaSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('it rejects a message with an unknown direction', () => {
  const result = ProtocolSchemaSchema.safeParse({
    procedures: {},
    messages: { 'exec.client': { direction: 'sideways', schema: {} } },
    errors: {},
    constants: {},
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['messages', 'exec.client', 'direction'],
  });
});
