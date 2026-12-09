import { expect, test } from 'bun:test';
import { SecretBindingSchema } from '@impz/api';
import { BINDING_FIXTURES } from '../test-utils/binding-fixtures';
import { buildCanonicalBinding, isRebind, isSameBinding } from './canonical-binding';

function setupTest() {
  return {
    parseBinding: (binding: unknown) => buildCanonicalBinding(SecretBindingSchema.parse(binding)),
  };
}

test('it expands a preset to the rules and env that impd lists', () => {
  const ctx = setupTest();
  const preset = ctx.parseBinding({ preset: 'npm' });

  const written = ctx.parseBinding({
    kind: 'static',
    rules: BINDING_FIXTURES.npmRules,
    env: ['NPM_TOKEN'],
  });

  expect(isSameBinding(preset, written)).toBe(true);
});

test('it compares rules and env as sets', () => {
  const ctx = setupTest();

  const left = ctx.parseBinding({
    kind: 'static',
    rules: [
      { host: 'a.example.com', header: 'authorization', scheme: 'bearer' },
      { host: 'b.example.com', header: 'x-key', scheme: 'raw' },
    ],
    env: ['ONE', 'TWO'],
  });

  const right = ctx.parseBinding({
    kind: 'static',
    rules: [
      { host: 'b.example.com', header: 'x-key', scheme: 'raw' },
      { host: 'a.example.com', header: 'authorization', scheme: 'bearer' },
    ],
    env: ['TWO', 'ONE'],
  });

  expect(isSameBinding(left, right)).toBe(true);
});

test('it writes an upstream as impd does, as an origin', () => {
  const ctx = setupTest();

  const withSlash = ctx.parseBinding({
    kind: 'static',
    rules: [{ ...BINDING_FIXTURES.npmRules[0], upstream: 'https://mirror.example.com/' }],
  });

  const withoutSlash = ctx.parseBinding({
    kind: 'static',
    rules: [{ ...BINDING_FIXTURES.npmRules[0], upstream: 'https://mirror.example.com' }],
  });

  expect(isSameBinding(withSlash, withoutSlash)).toBe(true);
});

test('it counts a change of the env alone as no rebind', () => {
  const ctx = setupTest();
  const before = ctx.parseBinding({ kind: 'static', rules: BINDING_FIXTURES.npmRules });

  const after = ctx.parseBinding({
    kind: 'static',
    rules: BINDING_FIXTURES.npmRules,
    env: ['NPM_TOKEN'],
  });

  expect(isRebind(before, after)).toBe(false);
});

test('it counts a change of the rules, the kind or the oauth settings as a rebind', () => {
  const ctx = setupTest();
  const oauth = { tokenUrl: 'https://auth.example.com/token', clientId: 'relay-client' };
  const base = ctx.parseBinding({ kind: 'oauth', rules: BINDING_FIXTURES.npmRules, oauth });

  const newRules = ctx.parseBinding({
    kind: 'oauth',
    rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
    oauth,
  });

  const newClient = ctx.parseBinding({
    kind: 'oauth',
    rules: BINDING_FIXTURES.npmRules,
    oauth: { ...oauth, clientId: 'other-client' },
  });

  const asStatic = ctx.parseBinding({ kind: 'static', rules: BINDING_FIXTURES.npmRules });

  expect([
    isRebind(base, newRules),
    isRebind(base, newClient),
    isRebind(base, asStatic),
  ]).toStrictEqual([true, true, true]);
});

test('it expands a github-app binding to the github preset’s rules and env, with its App and installation', () => {
  const ctx = setupTest();

  const binding = ctx.parseBinding({
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  expect(binding).toMatchObject({
    kind: 'github-app',
    env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  expect(binding.rules.map((rule) => rule.host)).toStrictEqual([
    'api.github.com',
    'github.com',
    'uploads.github.com',
  ]);
});

test('it counts a change of the installation or the client as a rebind', () => {
  const ctx = setupTest();

  const before = ctx.parseBinding({
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const otherInstallation = ctx.parseBinding({
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '9999' },
  });

  const otherClient = ctx.parseBinding({
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.otherclient', installationId: '4242' },
  });

  expect(isRebind(before, otherInstallation)).toBe(true);
  expect(isRebind(before, otherClient)).toBe(true);
  expect(isRebind(before, before)).toBe(false);
});

test('it tells a github-app binding from the github preset', () => {
  const ctx = setupTest();

  const app = ctx.parseBinding({
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  expect(isRebind(app, ctx.parseBinding({ preset: 'github' }))).toBe(true);
});

test('it counts a change of a github-app binding’s permissions as a rebind, and the order they are written in as none', () => {
  const ctx = setupTest();

  const app = (permissions?: Record<string, string>) =>
    ctx.parseBinding({
      kind: 'github-app',
      githubApp: {
        clientId: 'Iv1.fakeclient',
        installationId: '4242',
        ...(permissions !== undefined && { permissions }),
      },
    });

  const before = app({ contents: 'write', issues: 'read' });

  expect([
    isRebind(before, app({ issues: 'read', contents: 'write' })),
    isRebind(before, app({ contents: 'read', issues: 'read' })),
    isRebind(before, app({ contents: 'write' })),
    isRebind(before, app()),
  ]).toStrictEqual([false, true, true, true]);
});
