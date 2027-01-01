import { expect, test } from 'bun:test';
import { buildImpdSocketUrl } from './try-impd-socket';

test('#buildImpdSocketUrl opens /exec on the loopback port with the query', () => {
  expect(buildImpdSocketUrl('7070', '/exec', 'ticket=abc')).toBe(
    'ws://127.0.0.1:7070/exec?ticket=abc',
  );
});

test('#buildImpdSocketUrl opens /tunnel on the loopback port with the query', () => {
  expect(buildImpdSocketUrl('7070', '/tunnel', 'ticket=abc')).toBe(
    'ws://127.0.0.1:7070/tunnel?ticket=abc',
  );
});
