import { expect, test } from 'bun:test';
import { updateEnv } from '@zgeoff/testing';
import { probeSquashfsTools } from './probe-squashfs-tools';

test('#probeSquashfsTools finds no tools on an empty path', () => {
  updateEnv('PATH', '/nonexistent');

  expect(probeSquashfsTools()).toBeFalse();
});
