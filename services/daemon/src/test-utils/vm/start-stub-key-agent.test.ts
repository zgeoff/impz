import { expect, onTestFinished, test } from 'bun:test';
import { createConnection } from 'node:net';
import { AgentProtocol, utils } from 'ssh2';
import type { ParsedKey } from 'ssh2';
import invariant from 'tiny-invariant';
import { generateEd25519Key } from '../../surface/ssh/load-or-create-host-key';
import { startStubKeyAgent } from './start-stub-key-agent';

test('it lists its key, and signs with it', async () => {
  const key = utils.parseKey(generateEd25519Key().private);

  invariant(!(key instanceof Error));

  const agent = await startStubKeyAgent(key);

  const socket = createConnection(agent.path);

  const protocol = new AgentProtocol(true);

  onTestFinished(() => {
    socket.destroy();
  });

  socket.pipe(protocol).pipe(socket);

  const data = Buffer.from('a commit to sign');
  const listed = Promise.withResolvers<ParsedKey[]>();
  const signed = Promise.withResolvers<Buffer>();

  protocol.getIdentities((_failure, keys) => {
    listed.resolve(keys ?? []);
  });

  protocol.sign(key, data, (_failure, signature) => {
    signed.resolve(signature ?? Buffer.alloc(0));
  });

  const keys = await listed.promise;
  const signature = await signed.promise;

  expect(keys.map((each) => each.getPublicSSH())).toStrictEqual([key.getPublicSSH()]);
  expect(key.verify(data, signature)).toBeTrue();
});
