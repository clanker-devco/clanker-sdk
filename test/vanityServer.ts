import { afterEach, beforeEach } from 'bun:test';

// The v3 and v4 configs ask a hosted server for a salt that gives a ...4b07 address.
// Tests answer for it, so they don't depend on that server being up.
const VANITY_URL = 'https://vanity-v79d.onrender.com/find';

export const VANITY_ANSWER = {
  address: '0x1111111111111111111111111111111111114b07',
  salt: `0x${'22'.repeat(32)}`,
} as const;

export function stubVanityServer() {
  const requests: URL[] = [];
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    requests.length = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (`${url.origin}${url.pathname}` !== VANITY_URL) return realFetch(input, init);
      requests.push(url);
      return Response.json(VANITY_ANSWER);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  return requests;
}
