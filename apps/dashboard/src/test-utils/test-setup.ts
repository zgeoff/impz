import { afterAll, afterEach, beforeAll, mock } from 'bun:test';
import { buildStubBrowserFetch } from './build-stub-browser-fetch';
import { IMPD_ORIGIN } from './impd-origin';

const routedFetch = globalThis.fetch;

declare global {
  var happyDOM: { readonly setURL: (url: string) => void };
}

globalThis.happyDOM.setURL(`${IMPD_ORIGIN}/ui/`);

// impd's same-origin check reads the Sec-Fetch-Site header a browser sends;
// the stand-in wraps MSW's fetch, so MSW sees the header
beforeAll(() => {
  globalThis.fetch = buildStubBrowserFetch(globalThis.fetch, IMPD_ORIGIN);
});

afterEach(() => {
  mock.restore();
});

afterAll(() => {
  globalThis.fetch = routedFetch;
});
