import { expect, test } from 'bun:test';
import { isEventStream } from './is-event-stream';

test('it accepts an async iterator', () => {
  const events = new Blob(['picked']).stream().values();

  expect(isEventStream(events)).toBeTrue();
});

test.each([null, undefined, 'picked', ['picked'], { next: 'picked' }])(
  'it refuses %p, which streams nothing',
  (value) => {
    expect(isEventStream(value)).toBeFalse();
  },
);
