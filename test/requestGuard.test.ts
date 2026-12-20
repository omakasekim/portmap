import { describe, expect, it } from 'vitest';
import { checkLocalApiRequest } from '../src/cli/requestGuard.ts';

const PORT = 4322;

describe('local API request guard (CSRF / DNS-rebinding protection)', () => {
  it('allows same-origin requests from the portmap UI', () => {
    expect(checkLocalApiRequest({ method: 'GET', host: '127.0.0.1:4322' }, PORT).ok).toBe(true);
    expect(checkLocalApiRequest({ method: 'GET', host: 'localhost:4322', origin: 'http://localhost:4322' }, PORT).ok).toBe(true);
    expect(
      checkLocalApiRequest(
        { method: 'POST', host: '127.0.0.1:4322', origin: 'http://127.0.0.1:4322', contentType: 'application/json' },
        PORT,
      ).ok,
    ).toBe(true);
    expect(
      checkLocalApiRequest({ method: 'POST', host: '[::1]:4322', contentType: 'application/json; charset=utf-8' }, PORT).ok,
    ).toBe(true);
  });

  it('rejects cross-site POSTs (a no-cors text/plain form post from any website)', () => {
    const r = checkLocalApiRequest(
      { method: 'POST', host: '127.0.0.1:4322', origin: 'https://evil.example', contentType: 'text/plain;charset=UTF-8' },
      PORT,
    );
    expect(r.ok).toBe(false);
    expect(r.status).toBe(403);
  });

  it('rejects POSTs that are not JSON even without an Origin header', () => {
    const r = checkLocalApiRequest({ method: 'POST', host: '127.0.0.1:4322', contentType: 'text/plain' }, PORT);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(415);
  });

  it('rejects DNS-rebinding requests whose Host is not a loopback name on our port', () => {
    expect(checkLocalApiRequest({ method: 'GET', host: 'attacker.example:4322' }, PORT).ok).toBe(false);
    expect(checkLocalApiRequest({ method: 'GET', host: '127.0.0.1:9999' }, PORT).ok).toBe(false);
    expect(checkLocalApiRequest({ method: 'GET' }, PORT).ok).toBe(false);
  });

  it('rejects cross-origin GETs of the snapshot/event stream', () => {
    expect(checkLocalApiRequest({ method: 'GET', host: '127.0.0.1:4322', origin: 'http://127.0.0.1:5173' }, PORT).ok).toBe(false);
  });
});
