import { afterEach, describe, expect, it } from 'vitest';
import { isLoopback, tryLogin } from '../src/electron/loginFlow.js';
import { startFakeIrc, type FakeIrc, type FakeIrcOptions } from './helpers/fakeIrc.js';

let irc: FakeIrc | undefined;
afterEach(async () => {
  await irc?.close();
  irc = undefined;
});

async function attempt(server: FakeIrcOptions) {
  irc = await startFakeIrc(server);
  return tryLogin({
    host: '127.0.0.1',
    port: irc.port,
    tls: false,
    rejectUnauthorized: true,
    nick: 'tester',
    credentials: { sasl: { account: 'tester', password: 'pw' } },
    timeoutMs: 5000,
  });
}

describe('tryLogin', () => {
  it('reports a login that works, and joins nothing', async () => {
    expect(await attempt({ sasl: true })).toEqual({ ok: true, message: 'Login works.' });
    expect(irc!.received.some((line) => line.startsWith('JOIN'))).toBe(false);
  });

  it('says why one does not', async () => {
    const result = await attempt({ sasl: true, saslFails: true });
    expect(result).toEqual({
      ok: false,
      message: 'Login failed: wrong account name or password.',
    });
  });

  it('reports a server that cannot be reached', async () => {
    irc = await startFakeIrc();
    const { port } = irc;
    await irc.close();
    irc = undefined;
    const result = await tryLogin({
      host: '127.0.0.1',
      port,
      tls: false,
      rejectUnauthorized: true,
      nick: 'tester',
      credentials: { nickserv: { password: 'pw' } },
      timeoutMs: 5000,
    });
    expect(result.ok).toBe(false);
  });
});

it('knows this machine from others', () => {
  expect(['localhost', '127.0.0.1', '::1'].every(isLoopback)).toBe(true);
  expect(['127.0.0.1.example.net', 'localhost.example.net'].some(isLoopback)).toBe(false);
});
