import { expect, test } from 'bun:test';
import { sendSshRequest } from './send-ssh-request';

test('it resolves with the values a request answers after no failure', async () => {
  const settled = sendSshRequest<[number]>((done) => {
    done(undefined, 40_001);
  });

  await expect(settled).resolves.toStrictEqual([40_001]);
});

test('it resolves with no values for a request that answers only a null failure', async () => {
  const settled = sendSshRequest((done) => {
    done(null);
  });

  await expect(settled).resolves.toStrictEqual([]);
});

test('it rejects with the failure a request answers', async () => {
  const settled = sendSshRequest<[number]>((done) => {
    done(new Error('Unable to bind to 10.0.0.5:8000'), 0);
  });

  await expect(settled).rejects.toThrowWithMessage(Error, 'Unable to bind to 10.0.0.5:8000');
});
