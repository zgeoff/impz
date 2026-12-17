import { expect, test } from 'bun:test';
import { pickFetchUndo } from './pick-fetch-undo';

test.each([
  {
    title: 'frees the room first and asks the abort, before the accept with no copy held',
    read: { mayHaveAccepted: false, isCopyHeld: false, hasTicket: true },
    undo: { isRoomFreedFirst: true, isAbortAsked: true, isCopyReleased: true },
  },
  {
    title: 'keeps the room through the abort, before the accept with a copy held',
    read: { mayHaveAccepted: false, isCopyHeld: true, hasTicket: true },
    undo: { isRoomFreedFirst: false, isAbortAsked: true, isCopyReleased: true },
  },
  {
    title: 'asks no abort, before the accept with the ticket gone',
    read: { mayHaveAccepted: false, isCopyHeld: false, hasTicket: false },
    undo: { isRoomFreedFirst: true, isAbortAsked: false, isCopyReleased: true },
  },
  {
    title: 'keeps the copy and asks no abort, after a possible accept',
    read: { mayHaveAccepted: true, isCopyHeld: false, hasTicket: true },
    undo: { isRoomFreedFirst: false, isAbortAsked: false, isCopyReleased: false },
  },
])('#pickFetchUndo $title', (row) => {
  expect(pickFetchUndo(row.read)).toStrictEqual(row.undo);
});
