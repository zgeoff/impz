import { expect, test } from 'bun:test';
import { findAwakeWord } from './find-awake-word';

test.each([
  { title: 'a live hold', imp: { awakeUntilMs: 1001, uses: {} }, word: 'hold' },
  { title: 'a hold that ends now', imp: { awakeUntilMs: 1000, uses: {} }, word: null },
  { title: 'an open use', imp: { awakeUntilMs: null, uses: { exec: 1 } }, word: 'exec' },
  { title: 'a use that ended', imp: { awakeUntilMs: null, uses: { exec: 0 } }, word: null },
  {
    title: 'the first of two kinds of use that is open',
    imp: { awakeUntilMs: null, uses: { exec: 0, tunnel: 2 } },
    word: 'tunnel',
  },
])('it reads $title as $word', (row) => {
  const word = findAwakeWord(row.imp, { atMs: 1000, tcpConnections: 0, cpuPercent: null }, 10);

  expect(word).toBe(row.word);
});

test.each([
  { title: 'an open TCP connection', tcpConnections: 1, cpuPercent: null, word: 'tcp' },
  { title: 'CPU above the limit', tcpConnections: 0, cpuPercent: 10.1, word: 'cpu' },
  { title: 'CPU at the limit', tcpConnections: 0, cpuPercent: 10, word: null },
  { title: 'no earlier CPU figure', tcpConnections: 0, cpuPercent: null, word: null },
])('it reads $title as $word', (row) => {
  const word = findAwakeWord(
    { awakeUntilMs: null, uses: {} },
    { atMs: 1000, tcpConnections: row.tcpConnections, cpuPercent: row.cpuPercent },
    10,
  );

  expect(word).toBe(row.word);
});

test.each([
  { awakeUntilMs: 2000, uses: { exec: 1 }, tcpConnections: 1, word: 'hold' },
  { awakeUntilMs: null, uses: { exec: 1 }, tcpConnections: 1, word: 'exec' },
  { awakeUntilMs: null, uses: {}, tcpConnections: 1, word: 'tcp' },
])('it gives $word before the signs that rank below it', (row) => {
  const word = findAwakeWord(
    { awakeUntilMs: row.awakeUntilMs, uses: row.uses },
    { atMs: 1000, tcpConnections: row.tcpConnections, cpuPercent: 90 },
    10,
  );

  expect(word).toBe(row.word);
});
