import { expect, test } from 'bun:test';
import { isCursorInLog } from './is-cursor-in-log';

test.each([
  { title: 'accepts a cursor at the head', cursor: { after: 40, logId: 'log-a' }, isIn: true },
  { title: 'accepts a cursor behind the head', cursor: { after: 12, logId: 'log-a' }, isIn: true },
  { title: 'accepts a cursor with no log ID', cursor: { after: 12 }, isIn: true },
  { title: 'refuses a cursor of another log', cursor: { after: 12, logId: 'log-b' }, isIn: false },
  { title: 'refuses a cursor past the head', cursor: { after: 41 }, isIn: false },
])('it $title', (row) => {
  expect(isCursorInLog(row.cursor, { head: 40, logID: 'log-a' })).toBe(row.isIn);
});
