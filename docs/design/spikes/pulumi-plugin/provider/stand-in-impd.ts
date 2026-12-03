import { startTestImpd } from '@impz/testing';
// Starts impd on its stand-ins from @impz/testing and prints its URL and token. Runs until killed.
import { TEST_TOKEN } from '@impz/testing/test-token';

const impd = await startTestImpd({ version: '9.9.9-spike' });

console.log(JSON.stringify({ url: impd.url, token: TEST_TOKEN }));
process.on('SIGTERM', () => void impd.stop().then(() => process.exit(0)));

setInterval(() => {}, 1 << 30);
