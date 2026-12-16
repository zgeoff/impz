import { expect, test } from 'bun:test';
import { formatFilePage } from './format-file-page';

function setupTest() {
  return { encoding: 'utf8', maxBytes: 8, startLine: 7, offset: 0, lines: 2 } as const;
}

test.each([
  ['a\nb\nc', '7  a\n8  b\nContinue with startLine 9.'],
  ['a\nb\n', '7  a\n8  b\nEnd of file.'],
  ['abc\n123🙂', '7  abc\n8  123\nContinue with startLine 8 and offset 3.'],
  ['', 'End of file.'],
])('it reads %j without splitting a character', (source, expected) => {
  expect(formatFilePage(new TextEncoder().encode(source), setupTest())).toBe(expected);
});

test('it counts from the previous byte offset within a line', () => {
  expect(formatFilePage(new TextEncoder().encode('abcdéég'), { ...setupTest(), offset: 8 })).toBe(
    '7  abcdéé\nContinue with startLine 7 and offset 16.',
  );
});
