import { expect, test } from 'bun:test';
import { OperationSchema } from '../schemas/operation-schema';
import { buildMockOperation } from './build-mock-operation';

test('it builds the operation of a create that succeeded', () => {
  const operation: unknown = buildMockOperation();
  const parsed: unknown = OperationSchema.safeParse(operation).data;

  expect(operation).toStrictEqual({
    id: expect.any(String),
    kind: 'imp.create',
    impId: expect.any(String),
    parentId: null,
    principal: null,
    retryKey: null,
    state: 'succeeded',
    currentStep: null,
    steps: [
      {
        name: 'boot',
        state: 'succeeded',
        startedAt: expect.toBeValidDate(),
        endedAt: expect.toBeValidDate(),
      },
    ],
    result: null,
    error: null,
    cancelRequested: false,
    revision: expect.any(Number),
    createdAt: expect.toBeValidDate(),
    startedAt: expect.toBeValidDate(),
    endedAt: expect.toBeValidDate(),
  });

  expect(parsed).toStrictEqual(operation);
});

test('it applies overrides on top of the defaults', () => {
  const operation = buildMockOperation({ id: 'op-1', state: 'running', endedAt: null });

  expect([operation.id, operation.state, operation.endedAt]).toStrictEqual([
    'op-1',
    'running',
    null,
  ]);
});
