import { expect, test } from 'bun:test';
import { pickTagWrite } from './pick-tag-write';

test.each([
  {
    name: 'inserts a tag that names nothing',
    input: {
      tag: { scope: 'images' as const, name: 'ubuntu' },
      kind: 'image' as const,
      artifactId: 'a',
      namedId: null,
    },
    write: { kind: 'insert' },
  },
  {
    name: 'keeps a tag that names the artifact already',
    input: {
      tag: { scope: 'boot' as const, name: 'default' },
      kind: 'boot-template' as const,
      artifactId: 'a',
      namedId: 'a',
    },
    write: { kind: 'keep' },
  },
  {
    name: 'moves an image name to a newer artifact',
    input: {
      tag: { scope: 'images' as const, name: 'ubuntu' },
      kind: 'image' as const,
      artifactId: 'b',
      namedId: 'a',
    },
    write: { kind: 'move' },
  },
  {
    name: 'moves the sleep tag of an imp to a newer sleep artifact',
    input: {
      tag: { scope: { imp: 'x' }, name: 'sleep' },
      kind: 'sleep' as const,
      artifactId: 'b',
      namedId: 'a',
    },
    write: { kind: 'move' },
  },
  {
    name: 'refuses a checkpoint label that another artifact holds',
    input: {
      tag: { scope: { imp: 'x' }, name: 'before' },
      kind: 'checkpoint' as const,
      artifactId: 'b',
      namedId: 'a',
    },
    write: {
      kind: 'refuse',
      refusal: {
        code: 'ARTIFACT_TAG_TAKEN',
        tag: { scope: 'imp:x', name: 'before' },
        artifactId: 'a',
      },
    },
  },
  {
    name: 'refuses a boot tag that another artifact holds',
    input: {
      tag: { scope: 'boot' as const, name: 'default' },
      kind: 'boot-template' as const,
      artifactId: 'b',
      namedId: 'a',
    },
    write: {
      kind: 'refuse',
      refusal: {
        code: 'ARTIFACT_TAG_TAKEN',
        tag: { scope: 'boot', name: 'default' },
        artifactId: 'a',
      },
    },
  },
  {
    name: 'refuses the sleep tag for a checkpoint that finds it free',
    input: {
      tag: { scope: { imp: 'x' }, name: 'sleep' },
      kind: 'checkpoint' as const,
      artifactId: 'b',
      namedId: null,
    },
    write: {
      kind: 'refuse',
      refusal: { code: 'ARTIFACT_TAG_RESERVED', tag: { scope: 'imp:x', name: 'sleep' } },
    },
  },
  {
    name: 'refuses the sleep tag for a checkpoint that finds it taken',
    input: {
      tag: { scope: { imp: 'x' }, name: 'sleep' },
      kind: 'checkpoint' as const,
      artifactId: 'b',
      namedId: 'a',
    },
    write: {
      kind: 'refuse',
      refusal: { code: 'ARTIFACT_TAG_RESERVED', tag: { scope: 'imp:x', name: 'sleep' } },
    },
  },
])('#pickTagWrite $name', (row) => {
  expect(pickTagWrite(row.input)).toStrictEqual(row.write);
});

test('#pickTagWrite refuses to move an image name from a template to an image', () => {
  const write = pickTagWrite({
    tag: { scope: 'images', name: 'box' },
    kind: 'image',
    artifactId: null,
    namedId: 'a',
    namedKind: 'template',
  });

  expect(write).toStrictEqual({
    kind: 'refuse',
    refusal: {
      code: 'ARTIFACT_TAG_TAKEN',
      tag: { scope: 'images', name: 'box' },
      artifactId: 'a',
    },
  });
});

test('#pickTagWrite moves an image name from a template to a newer template', () => {
  const write = pickTagWrite({
    tag: { scope: 'images', name: 'box' },
    kind: 'template',
    artifactId: 'b',
    namedId: 'a',
    namedKind: 'template',
  });

  expect(write).toStrictEqual({ kind: 'move' });
});
