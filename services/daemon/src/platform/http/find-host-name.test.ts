import { expect, test } from 'bun:test';
import { findHostName } from './find-host-name';

test.each([
  { header: 'imp:7070', host: 'imp' },
  { header: 'IMP.tail1234.ts.net:7070', host: 'imp.tail1234.ts.net' },
  { header: '[FD7A:115C:A1E0::7]:7070', host: '[fd7a:115c:a1e0::7]' },
  { header: 'localhost', host: 'localhost' },
  { header: 'imp 7070', host: null },
  { header: '', host: null },
  { header: null, host: null },
])('it reads the host of $header as $host', (row) => {
  expect(findHostName(row.header)).toBe(row.host);
});
