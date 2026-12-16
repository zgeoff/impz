import { expect, test } from 'bun:test';
import { readToolData } from './read-tool-data';

test('it reads the text answer of a call', () => {
  expect(
    readToolData({
      content: [{ type: 'text', text: 'Destroyed e2e-mcp-a.' }],
      isError: false,
    }),
  ).toBe('Destroyed e2e-mcp-a.');
});

test('it reads a call without a text answer as empty', () => {
  expect(readToolData({ content: [], isError: false })).toBe('');
});

test('it throws with the text of a failed call', () => {
  expect(() =>
    readToolData({
      content: [{ type: 'text', text: 'NOT_FOUND: imp e2e-mcp-a not found' }],
      isError: true,
    }),
  ).toThrowWithMessage(TypeError, 'the tool failed: NOT_FOUND: imp e2e-mcp-a not found');
});
