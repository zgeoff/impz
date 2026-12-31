import { expect, mock, test } from 'bun:test';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { requireHttpsLabel } from './require-https-label';

test('it refuses to start when an imp already has the name of the API host', async () => {
  const dash = buildMockCoreImp({ name: 'dash', project: null });

  const outcome = requireHttpsLabel({ apiHost: 'dash.imp.example.com', label: 'dash' }, () =>
    Promise.resolve([dash]),
  );

  await expect(outcome).rejects.toThrowWithMessage(
    Error,
    'IMP_API_HOST dash.imp.example.com is the hostname of the imp dash; destroy that imp, or choose another host',
  );
});

test('it refuses to start when an imp in a project has the label of the API host', async () => {
  const dash = buildMockCoreImp({ name: 'dash', project: 'shop' });

  const outcome = requireHttpsLabel(
    { apiHost: 'dash--shop.imp.example.com', label: 'dash--shop' },
    () => Promise.resolve([dash]),
  );

  await expect(outcome).rejects.toThrowWithMessage(
    Error,
    'IMP_API_HOST dash--shop.imp.example.com is the hostname of the imp shop/dash; destroy that imp, or choose another host',
  );
});

test('it refuses to start when a service has the label of the API host', async () => {
  const shop = buildMockCoreImp({ name: 'shop', project: null, servicePorts: { web: 3000 } });

  const outcome = requireHttpsLabel(
    { apiHost: 'web--shop.imp.example.com', label: 'web--shop' },
    () => Promise.resolve([shop]),
  );

  await expect(outcome).rejects.toThrowWithMessage(
    Error,
    'IMP_API_HOST web--shop.imp.example.com is the hostname of service web of imp shop; remove that service, or choose another host',
  );
});

test('it starts when no imp has the name of the API host', async () => {
  const dev = buildMockCoreImp({ name: 'dev', project: null, servicePorts: { dash: 3000 } });

  const outcome = requireHttpsLabel({ apiHost: 'dash.imp.example.com', label: 'dash' }, () =>
    Promise.resolve([dev]),
  );

  await expect(outcome).resolves.toBeUndefined();
});

test('it starts when an imp in a project has the label of the API host as its bare name', async () => {
  const dash = buildMockCoreImp({ name: 'dash', project: 'shop' });

  const outcome = requireHttpsLabel({ apiHost: 'dash.imp.example.com', label: 'dash' }, () =>
    Promise.resolve([dash]),
  );

  await expect(outcome).resolves.toBeUndefined();
});

test('it refuses to start when an imp with a doubled hyphen in its name has the label of the API host', async () => {
  const dash = buildMockCoreImp({ name: 'dash--shop', project: null });

  const outcome = requireHttpsLabel(
    { apiHost: 'dash--shop.imp.example.com', label: 'dash--shop' },
    () => Promise.resolve([dash]),
  );

  await expect(outcome).rejects.toThrowWithMessage(
    Error,
    'IMP_API_HOST dash--shop.imp.example.com is the hostname of the imp dash--shop; destroy that imp, or choose another host',
  );
});

test('it reads no imp when the API is on the domain itself', async () => {
  const listImps = mock(() => Promise.resolve([]));

  await requireHttpsLabel({ apiHost: 'imp.example.com', label: null }, listImps);

  expect(listImps).not.toHaveBeenCalled();
});
