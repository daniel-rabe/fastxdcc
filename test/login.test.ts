/** Logging in to an account, against a server that behaves the way networks do. */

import { afterEach, describe, expect, it } from 'vitest';
import { IrcClient, type AuthEvent, type ClientOptions } from '../src/irc/client.js';
import { startFakeIrc, type FakeIrc, type FakeIrcOptions } from './helpers/fakeIrc.js';

let irc: FakeIrc | undefined;
let client: IrcClient | undefined;

afterEach(async () => {
  client?.quit();
  client = undefined;
  await irc?.close();
  irc = undefined;
});

interface Run {
  client: IrcClient;
  irc: FakeIrc;
  events: AuthEvent[];
  status: string[];
}

async function run(server: FakeIrcOptions, options: Partial<ClientOptions>): Promise<Run> {
  irc = await startFakeIrc(server);
  client = new IrcClient({
    host: '127.0.0.1',
    port: irc.port,
    tls: false,
    nick: 'tester',
    maxReconnectAttempts: 0,
    messageInterval: 5,
    channels: [{ name: '#packs' }],
    ...options,
  });
  const events: AuthEvent[] = [];
  const status: string[] = [];
  client.on('error', () => {});
  client.on('auth', (event) => events.push(event));
  client.on('status', (text) => status.push(text));
  client.connect();
  return { client, irc, events, status };
}

const both = { sasl: { account: 'tester', password: 'pw' }, nickserv: { password: 'pw' } };

/** A NickServ that knows one password and answers in Atheme's words. */
const nickserv =
  (password: string, extra?: (command: string, ctx: Parameters<NonNullable<FakeIrcOptions['onPrivmsg']>>[2]) => void) =>
  (target: string, text: string, ctx: Parameters<NonNullable<FakeIrcOptions['onPrivmsg']>>[2]) => {
    if (!/^nickserv/i.test(target)) return;
    const say = (line: string) => ctx.send(`:NickServ!s@services NOTICE ${ctx.nick} :${line}`);
    const [command = '', ...args] = text.split(' ');
    if (command === 'IDENTIFY') {
      if (args.at(-1) === password) {
        ctx.admit();
        say('You are now identified for \x02tester\x02.');
      } else say('Invalid password for \x02tester\x02.');
      return;
    }
    if (extra) extra(command, ctx);
    else say(`Invalid command. Use \x02/msg NickServ help\x02 for a command listing.`);
  };

const indexOf = (server: FakeIrc, pattern: RegExp) =>
  server.received.findIndex((line) => pattern.test(line));

describe('logging in', () => {
  it('joins only after NickServ has confirmed', async () => {
    const r = await run(
      { membersOnly: ['#packs'], onPrivmsg: nickserv('pw') },
      { nickserv: { password: 'pw' } },
    );
    await new Promise<void>((resolve) => r.client.once('joined', () => resolve()));
    expect(r.client.authState).toBe('ok');
    expect(r.irc.received.filter((line) => line.startsWith('JOIN'))).toHaveLength(1);
    expect(indexOf(r.irc, /IDENTIFY/)).toBeLessThan(indexOf(r.irc, /^JOIN/));
  });

  it('uses SASL when offered and leaves NickServ out of it', async () => {
    const r = await run({ sasl: true }, both);
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.events.map((event) => event.state)).toEqual(['pending', 'ok']);
    expect(indexOf(r.irc, /NickServ/)).toBe(-1);
  });

  it('falls back to NickServ without SASL', async () => {
    const r = await run({ onPrivmsg: nickserv('pw') }, both);
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.authState).toBe('ok');
  });

  it('does not offer NickServ a password SASL has just refused', async () => {
    const r = await run({ sasl: true, saslFails: true }, both);
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.events.at(-1)).toEqual({
      state: 'failed',
      reason: 'wrong account name or password',
    });
    expect(indexOf(r.irc, /NickServ/)).toBe(-1);
  });

  it('reports a password NickServ refuses, and joins anyway', async () => {
    const r = await run({ onPrivmsg: nickserv('right') }, { nickserv: { password: 'wrong' } });
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.authState).toBe('failed');
  });

  it('joins without an answer once the wait is over', async () => {
    const r = await run({}, { nickserv: { password: 'pw' }, loginTimeoutMs: 100 });
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.authState).toBe('unconfirmed');
  });

  it('does not wait for a NickServ that is not there', async () => {
    const r = await run(
      { onPrivmsg: (target, _text, ctx) => ctx.send(`:s 401 ${ctx.nick} ${target} :No such nick`) },
      { nickserv: { password: 'pw' } },
    );
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.events.at(-1)?.reason).toMatch(/not available/);
  });

  it('writes to the full address of a service and hears its plain nick', async () => {
    const r = await run(
      { onPrivmsg: nickserv('pw') },
      { nickserv: { password: 'pw', account: 'acct', service: 'NickServ@services.example.net' } },
    );
    await r.irc.waitFor(/^PRIVMSG NickServ@services\.example\.net :IDENTIFY acct pw$/);
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.authState).toBe('ok');
  });

  it('never puts the password in a status line', async () => {
    const r = await run(
      { heldNick: 'tester', onPrivmsg: nickserv('hunter2') },
      { nickserv: { password: 'hunter2' } },
    );
    await r.irc.waitFor(/IDENTIFY/);
    expect(r.status.join('\n')).not.toContain('hunter2');
  });

  it('gets into channels that refused us once a corrected password is given', async () => {
    const r = await run(
      { membersOnly: ['#packs'], onPrivmsg: nickserv('right') },
      { nickserv: { password: 'wrong' }, channels: [{ name: '#packs', key: 'k' }] },
    );
    await new Promise<void>((resolve) => r.client.once('joinFailed', () => resolve()));
    r.client.login({ nickserv: { password: 'right' } });
    await new Promise<void>((resolve) => r.client.once('joined', () => resolve()));
    expect(r.irc.received.filter((line) => line === 'JOIN #packs k')).toHaveLength(2);
  });

  it('says when the nick belongs to an account and there is no login', async () => {
    const r = await run({}, {});
    const wanted = new Promise<void>((resolve) => r.client.once('loginWanted', () => resolve()));
    await r.irc.waitFor(/^JOIN/);
    r.irc.send(':NickServ!s@services NOTICE tester :This nickname is registered. Please identify.');
    await wanted;
  });

  it('believes no one but NickServ', async () => {
    const r = await run({}, { nickserv: { password: 'pw' }, loginTimeoutMs: 300 });
    await r.irc.waitFor(/IDENTIFY/);
    r.irc.send(':mallory!u@h NOTICE tester :You are now identified for tester.');
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.authState).toBe('unconfirmed');
  });
});

describe('taking the nick back', () => {
  it('logs in by name and regains the nick before joining', async () => {
    const r = await run(
      {
        heldNick: 'tester',
        onPrivmsg: nickserv('pw', (command, ctx) => {
          if (command === 'REGAIN') {
            ctx.release();
            ctx.send(`:NickServ!s@services NOTICE ${ctx.nick} :\x02tester\x02 has been regained.`);
          }
        }),
      },
      { nickserv: { password: 'pw' } },
    );
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.irc.received).toContain('PRIVMSG NickServ :IDENTIFY tester pw');
    expect(r.client.nick).toBe('tester');
  });

  it('tries the next command when a network does not know the first', async () => {
    const r = await run(
      {
        heldNick: 'tester',
        onPrivmsg: nickserv('pw', (command, ctx) => {
          if (command === 'GHOST') ctx.release();
          ctx.send(`:NickServ!s@services NOTICE ${ctx.nick} :${command === 'GHOST' ? 'Ghost with your nick has been killed.' : 'Unknown command.'}`);
        }),
      },
      { nickserv: { password: 'pw' } },
    );
    await r.irc.waitFor(/^JOIN #packs/);
    expect(r.client.nick).toBe('tester');
  });

  it('joins under the other nick when nothing helps', async () => {
    const r = await run(
      { heldNick: 'tester', onPrivmsg: nickserv('pw') },
      { nickserv: { password: 'pw' } },
    );
    await r.irc.waitFor(/^JOIN #packs/, 10_000);
    expect(r.client.nick).toBe('tester_');
    expect(r.status.some((line) => line.startsWith('Could not take back'))).toBe(true);
  });

  it('leaves the nick alone when told to', async () => {
    const r = await run(
      { heldNick: 'tester', onPrivmsg: nickserv('pw') },
      { nickserv: { password: 'pw' }, regainNick: false },
    );
    await r.irc.waitFor(/^JOIN #packs/);
    expect(indexOf(r.irc, /REGAIN/)).toBe(-1);
  });
});

it('does not offer a refused password again when reconnecting', async () => {
  irc = await startFakeIrc({ sasl: true, saslFails: true });
  client = new IrcClient({
    host: '127.0.0.1',
    port: irc.port,
    tls: false,
    nick: 'tester',
    messageInterval: 5,
    ...both,
  });
  client.on('error', () => {});
  client.connect();
  await new Promise<void>((resolve) => client!.once('ready', () => resolve()));
  const before = irc.received.length;
  irc.send('ERROR :bye');
  irc.drop();
  await new Promise<void>((resolve) => client!.once('state', () => resolve()));
  await new Promise<void>((resolve) => client!.once('ready', () => resolve()));
  const second = irc.received.slice(before);
  expect(second.some((line) => line.startsWith('NICK'))).toBe(true);
  expect(second.some((line) => /AUTHENTICATE|NickServ/.test(line))).toBe(false);
  expect(client.authState).toBe('failed');
});
