import { expect, test } from 'bun:test';
import { pickImageStock } from './pick-image-stock';

test('#pickImageStock builds an image the host lacks', () => {
  expect(pickImageStock(new Map(), 'e2e-tiny-1', 'sha256:a')).toBe('build');
});

test('#pickImageStock keeps an image that has the source digest', () => {
  const have = new Map([['e2e-tiny-1', 'sha256:a']]);

  expect(pickImageStock(have, 'e2e-tiny-1', 'sha256:a')).toBe('keep');
});

test('#pickImageStock replaces an image of the same name with another digest than the source', () => {
  const have = new Map([['e2e-tiny-1', 'sha256:b']]);

  expect(pickImageStock(have, 'e2e-tiny-1', 'sha256:a')).toBe('replace');
});

test('#pickImageStock keeps an image of the name when there is no source digest', () => {
  const have = new Map([['e2e-tiny-1', 'sha256:b']]);

  expect(pickImageStock(have, 'e2e-tiny-1', undefined)).toBe('keep');
});
