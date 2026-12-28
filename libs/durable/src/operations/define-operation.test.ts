import { expect, expectTypeOf, test } from 'bun:test';
import { defineOperation } from './define-operation';
import type { OperationStepDefinition, StepDefinition } from './define-operation';

test('it keeps the steps in the order the definition lists them', () => {
  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: {
      measure: { onRestart: 'rerun', run: () => Promise.resolve({}) },
      cut: { onRestart: 'fail', run: () => Promise.resolve({}) },
    },
  });

  expect(shelf.steps.map((step) => [step.name, step.onRestart])).toStrictEqual([
    ['measure', 'rerun'],
    ['cut', 'fail'],
  ]);
});

test('it hands each step the params its parser returns', async () => {
  const seen: unknown[] = [];

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: (value) => ({ label: String(value) }),
    steps: {
      cut: {
        onRestart: 'rerun',
        run: (ctx) => {
          seen.push(ctx.params);

          return Promise.resolve({});
        },
      },
    },
  });

  await shelf.steps[0]?.run({
    operationId: 'op-1',
    targetId: null,
    params: 'oak',
    signal: new AbortController().signal,
    undoRecord: null,
    writeUndo: () => Promise.resolve(),
  });

  expect(seen).toStrictEqual([{ label: 'oak' }]);
});

test('it gives a step with no undo a null undo', () => {
  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: { cut: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  expect(shelf.steps[0]?.undo).toBeNull();
});

test('it keeps the resolve of an unknown step', () => {
  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: {
      cut: {
        onRestart: 'unknown',
        run: () => Promise.resolve({}),
        resolve: () => Promise.resolve('rerun'),
      },
      measure: { onRestart: 'unknown', run: () => Promise.resolve({}) },
    },
  });

  expect(shelf.steps.map((step) => step.resolve === null)).toStrictEqual([false, true]);
});

test.each(['rerun', 'fail'] as const)('it refuses a resolve on a step with the %s rule', (rule) => {
  // defineProperty adds the field the type forbids, and keeps the type of the step it was given
  const cut = Object.defineProperty(
    { onRestart: rule, run: () => Promise.resolve({}) },
    'resolve',
    {
      value: () => Promise.resolve('rerun'),
      enumerable: true,
    },
  );

  expect(() =>
    defineOperation({
      kind: 'shelf.build',
      parseParams: () => ({ label: 'oak' }),
      steps: { cut },
    }),
  ).toThrow(/only an unknown step resolves/u);
});

test('it types resolve only on a step with the unknown rule', () => {
  type Step = StepDefinition<{ label: string }, unknown>;

  expectTypeOf<Extract<Step, { onRestart: 'unknown' }>['resolve']>().not.toBeNever();

  expectTypeOf<
    Extract<Step, { onRestart: 'rerun' | 'fail' }>['resolve']
  >().toEqualTypeOf<undefined>();
});

test('it forbids undo on a final or after step', () => {
  type Step = OperationStepDefinition<{ label: string }, unknown>;

  expectTypeOf<Extract<Step, { kind: 'final' | 'after' }>['undo']>().toEqualTypeOf<undefined>();
});

test('it refuses an ordinary step after a final step', () => {
  expect(() =>
    defineOperation({
      kind: 'parcel.send',
      parseParams: () => null,
      steps: {
        send: {
          kind: 'final',
          onRestart: 'rerun',
          run: () => Promise.resolve({ kind: 'done' as const }),
        },
        pack: { onRestart: 'rerun', run: () => Promise.resolve(undefined) },
      },
    }),
  ).toThrow(/after steps/u);
});

test('it requires a final step for a success check so the last ordinary step cannot skip it', () => {
  expect(() =>
    defineOperation({
      kind: 'shelf.build',
      parseParams: () => ({ label: 'oak' }),
      steps: { cut: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
      prepareSuccess: () => Promise.resolve({}),
    }),
  ).toThrow('a success check requires a final step');
});
