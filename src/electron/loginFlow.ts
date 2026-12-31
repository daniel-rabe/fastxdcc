/**
 * The questions around a login that need no window: whether a connection is private enough
 * for a password, and whether one works when tried on its own.
 */

import { IrcClient, type Credentials } from '../irc/client.js';

/** Traffic to this machine never crosses a network, so TLS has nothing to protect. */
export function isLoopback(host: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());
}

export interface LoginTest {
  host: string;
  port: number;
  tls: boolean;
  rejectUnauthorized: boolean;
  nick: string;
  credentials: Credentials;
  timeoutMs?: number;
}

/**
 * Connect, log in, and leave again. Joins nothing and never takes the nick back, since
 * whoever holds it may well be our own running connection.
 */
export function tryLogin(test: LoginTest): Promise<{ ok: boolean; message: string }> {
  const { timeoutMs = 40_000, credentials, ...where } = test;
  return new Promise((resolve) => {
    const client = new IrcClient({
      ...where,
      ...credentials,
      regainNick: false,
      maxReconnectAttempts: 0,
    });
    let settled = false;
    const finish = (ok: boolean, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.quit();
      resolve({ ok, message });
    };
    const timer = setTimeout(() => finish(false, 'No answer from the server.'), timeoutMs);
    client.on('auth', ({ state, reason }) => {
      if (state === 'ok') finish(true, 'Login works.');
      else if (state === 'failed') finish(false, `Login failed: ${reason ?? 'refused'}.`);
      else if (state === 'unconfirmed') finish(false, 'The password was sent, but not confirmed.');
    });
    client.on('error', (err) => finish(false, err.message));
    client.on('closed', () => finish(false, 'The server closed the connection.'));
    client.connect();
  });
}
