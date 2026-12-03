import { expect, test } from 'bun:test';
import { isExtensionlessShell } from './is-extensionless-shell.ts';

interface ShellCase {
  readonly name: string;
  readonly path: string;
  readonly firstLine: string;
  readonly expected: boolean;
}

test.each<ShellCase>([
  { name: 'a bash shebang', path: 'scripts/impz', firstLine: '#!/bin/bash', expected: true },
  {
    name: 'an env bash shebang',
    path: 'bin/run',
    firstLine: '#!/usr/bin/env bash',
    expected: true,
  },
  { name: 'a sh shebang with a flag', path: 'bin/run', firstLine: '#!/bin/sh -e', expected: true },
  {
    name: 'a shellcheck shell directive',
    path: 'lib/env',
    firstLine: '# shellcheck shell=bash',
    expected: true,
  },
  {
    name: 'a script with a .sh name',
    path: 'scripts/run.sh',
    firstLine: '#!/bin/bash',
    expected: false,
  },
  { name: 'a bun shebang', path: 'bin/run', firstLine: '#!/usr/bin/env bun', expected: false },
  { name: 'a text file', path: 'README', firstLine: 'hello', expected: false },
])('#isExtensionlessShell $name is $expected', (row) => {
  expect(isExtensionlessShell(row.path, row.firstLine)).toBe(row.expected);
});
