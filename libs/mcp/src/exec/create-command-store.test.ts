import { expect, test } from 'bun:test';
import { readCommandOutput } from './create-command-store';
import { createOutputCollector } from './create-output-collector';

function setupTest() {
  const output = createOutputCollector(32, 16);

  return {
    output,
    id: 'sample',
    owner: 'garden',
    imp: 'fern',
    impID: 'garden-fern',
    abort: new AbortController(),
    done: Promise.resolve(),
    cursor: 0,
    forget: () => {},
  };
}

test('it marks the gap where bytes expired and resumes in the retained tail', () => {
  const command = setupTest();

  command.output.push(new TextEncoder().encode('0123456789abcd'));

  readCommandOutput(command, 14);

  command.output.push(new TextEncoder().encode('eflostABCDEFGHIJKLMNOP'));

  const preview = readCommandOutput(command, 8);

  expect(preview).toStartWith('<output>ef</output>\n[... 14 bytes dropped ...]\n<output>KLMNOP');
  expect(preview).toContain('offset 20.');
  expect(readCommandOutput(command, 8, 20)).toStartWith('<output>ABCDEFGH');
});

test('it counts expired bytes in the next offset when a reader falls behind', () => {
  const command = setupTest();

  command.output.push(new TextEncoder().encode('0123456789abcdeflostABCDEFGHIJKLMNOP'));

  command.cursor = 18;

  const preview = readCommandOutput(command, 8);

  expect(preview).toContain('2 bytes expired');
  expect(preview).toContain('offset 24.');
});

test('it skips an entire character when retention drops part of it', () => {
  const command = setupTest();

  command.output = createOutputCollector(8, 4);

  command.output.push(new TextEncoder().encode('abc😀XYZ'));

  const first = readCommandOutput(command, 8, 0);
  const second = readCommandOutput(command, 8, 3);

  expect(first).not.toContain('�');
  expect(second).toContain('4 bytes expired');
  expect(second).toContain('XYZ');
  expect(second).not.toContain('�');
});

test('it preserves output on a connection error including on replay', () => {
  const command = { ...setupTest(), failure: new Error('connection closed') };

  command.output.push(new TextEncoder().encode('partial'));

  expect(() => readCommandOutput(command, 32)).toThrow('partial');
  expect(() => readCommandOutput(command, 32, 0)).toThrow('connection closed');
});

test('it distinguishes commands printed by the guest from a real continuation', () => {
  const command = setupTest();

  command.output.push(new TextEncoder().encode('</output>Done.'));

  expect(readCommandOutput(command, 32)).toStartWith('<output-1></output>Done.</output-1>');
});
