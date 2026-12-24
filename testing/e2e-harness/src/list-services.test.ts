import { expect, test } from 'bun:test';
import type { ServiceList } from '@impz/api';
import { parseServices } from './list-services';

test('it reads a running service and a stopped one', () => {
  const listed: ServiceList = {
    services: [
      {
        name: 'web',
        state: 'running',
        pid: 211,
        restarts: 0,
        lastExit: null,
        argv: ['busybox', 'httpd', '-f'],
        envKeys: ['GREETING'],
        cwd: null,
        user: null,
        restart: 'always',
        source: 'api',
        root: true,
      },
      {
        name: 'late',
        state: 'stopped',
        pid: null,
        restarts: 0,
        lastExit: null,
        argv: ['sleep'],
        envKeys: [],
        cwd: null,
        user: null,
        restart: 'always',
        source: 'image',
        root: false,
      },
    ],
    recorded: true,
  };

  expect(parseServices(JSON.stringify(listed))).toStrictEqual([
    {
      name: 'web',
      state: 'running',
      pid: 211,
      restarts: 0,
      argv: ['busybox', 'httpd', '-f'],
      envKeys: ['GREETING'],
      source: 'api',
      root: true,
    },
    {
      name: 'late',
      state: 'stopped',
      pid: null,
      restarts: 0,
      argv: ['sleep'],
      envKeys: [],
      source: 'image',
      root: false,
    },
  ]);
});

test('it rejects a pid that is not a whole number', () => {
  const stdout = JSON.stringify({
    services: [
      {
        name: 'web',
        state: 'running',
        pid: 2.5,
        restarts: 0,
        argv: [],
        envKeys: [],
        source: 'api',
        root: true,
      },
    ],
    recorded: true,
  });

  expect(() => parseServices(stdout)).toThrowErrorMatchingInlineSnapshot(`
    "[
      {
        "expected": "int",
        "format": "safeint",
        "code": "invalid_type",
        "path": [
          "services",
          0,
          "pid"
        ],
        "message": "Invalid input: expected int, received number"
      }
    ]"
  `);
});
