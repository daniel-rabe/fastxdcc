import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/app/configFile.js';
import {
  LoginStore,
  credentialsFor,
  migrateCredentials,
  type Cipher,
  type LoginFields,
} from '../src/app/logins.js';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fastxdcc-logins-'));
  file = path.join(dir, 'nested', 'logins.json');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Reversible and unreadable, which is all these tests need of a cipher. */
function cipher(over: Partial<Cipher> = {}): Cipher {
  return {
    available: async () => true,
    encrypt: async (text) => Buffer.from([...text].reverse().join('')).toString('hex'),
    decrypt: async (data) => ({
      text: [...Buffer.from(data, 'hex').toString()].reverse().join(''),
      stale: false,
    }),
    ...over,
  };
}

const login = (over: Partial<LoginFields> = {}): LoginFields => ({
  host: 'irc.example.net',
  nick: 'me',
  method: 'auto',
  regainNick: true,
  ...over,
});

async function stored(over: Partial<Cipher> = {}): Promise<LoginStore> {
  const store = new LoginStore(file, cipher(over));
  await store.load();
  await store.save({ login: login(), password: 'hunter2', savePassword: true });
  return store;
}

describe('LoginStore', () => {
  it('keeps a password across a restart without writing it readably', async () => {
    await stored();
    expect(await readFile(file, 'utf8')).not.toContain('hunter2');

    const again = new LoginStore(file, cipher());
    await again.load();
    expect(await again.password('IRC.Example.Net')).toBe('hunter2');
  });

  it('never lists the password, encrypted or not', async () => {
    const store = await stored();
    expect(store.list()).toEqual([{ ...login(), hasPassword: true }]);
  });

  it('has nothing for any other server', async () => {
    const store = await stored();
    expect(store.find('example.net')).toBeUndefined();
    expect(await store.password('irc.example.net.evil.example')).toBeUndefined();
  });

  it('keeps the saved password when an edit leaves it blank', async () => {
    const store = await stored();
    await store.save({
      original: 'irc.example.net',
      login: login({ nick: 'other' }),
      savePassword: true,
    });
    expect(store.find('irc.example.net')?.nick).toBe('other');
    expect(await store.password('irc.example.net')).toBe('hunter2');
  });

  it('will not carry a password over to another server', async () => {
    const store = await stored();
    const save = store.save({
      original: 'irc.example.net',
      login: login({ host: 'irc.other.example' }),
      savePassword: true,
    });
    await expect(save).rejects.toThrow(/password again/);
    expect(store.find('irc.other.example')).toBeUndefined();
  });

  it('forgets the password when told not to save it', async () => {
    const store = await stored();
    await store.save({ original: 'irc.example.net', login: login(), savePassword: false });
    expect(store.find('irc.example.net')?.hasPassword).toBe(false);
  });

  it('allows one login per server', async () => {
    const store = await stored();
    const save = store.save({
      login: login({ host: 'IRC.example.net' }),
      password: 'x',
      savePassword: true,
    });
    await expect(save).rejects.toThrow(/already a login/);
  });

  it('refuses to save a password it cannot encrypt', async () => {
    const store = new LoginStore(file, cipher({ available: async () => false }));
    const save = store.save({ login: login(), password: 'hunter2', savePassword: true });
    await expect(save).rejects.toThrow(/cannot encrypt/);
    expect(store.list()).toEqual([]);
  });

  it('refuses a password NickServ could not be given', async () => {
    const store = new LoginStore(file, cipher());
    const save = (method: LoginFields['method']) =>
      store.save({ login: login({ method }), password: 'two words', savePassword: true });
    await expect(save('auto')).rejects.toThrow(/spaces/);
    await expect(save('sasl')).resolves.toBeUndefined();
  });

  it('treats a password from another computer as missing', async () => {
    const store = await stored({
      decrypt: async () => {
        throw new Error('wrong key');
      },
    });
    expect(await store.password('irc.example.net')).toBeUndefined();
  });

  it('encrypts again when the system changes its key', async () => {
    let stale = true;
    let encrypted = 0;
    const base = cipher();
    const store = await stored({
      encrypt: (text) => {
        encrypted++;
        return base.encrypt(text);
      },
      decrypt: async (data) => ({ ...(await base.decrypt(data)), stale }),
    });
    expect(await store.password('irc.example.net')).toBe('hunter2');
    expect(encrypted).toBe(2);
    stale = false;
    expect(await store.password('irc.example.net')).toBe('hunter2');
    expect(encrypted).toBe(2);
  });

  it('moves an unreadable file aside instead of overwriting it', async () => {
    await stored();
    await writeFile(file, '{ nope');
    const store = new LoginStore(file, cipher());
    await expect(store.load()).rejects.toThrow(/moved to/);
    expect(await readFile(`${file}.unreadable`, 'utf8')).toBe('{ nope');
    expect(store.list()).toEqual([]);
  });

  it('survives many saves at once', async () => {
    const store = await stored();
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.markNotMine(`host${i}`)));
    const again = new LoginStore(file, cipher());
    await again.load();
    expect(again.isNotMine('HOST19')).toBe(true);
    expect(again.list()).toHaveLength(1);
  });
});

describe('credentialsFor', () => {
  it('offers both ways in by default, and only the chosen one otherwise', () => {
    expect(credentialsFor(login(), 'pw')).toEqual({
      sasl: { account: 'me', password: 'pw' },
      nickserv: { password: 'pw' },
    });
    expect(credentialsFor(login({ method: 'sasl', account: 'acct' }), 'pw')).toEqual({
      sasl: { account: 'acct', password: 'pw' },
    });
    expect(credentialsFor(login({ method: 'nickserv', service: 'NickServ@s' }), 'pw')).toEqual({
      nickserv: { password: 'pw', service: 'NickServ@s' },
    });
  });
});

describe('migrateCredentials', () => {
  function old(network: Record<string, unknown>) {
    const base = defaultConfig(dir);
    return {
      ...base,
      network: { ...base.network, host: 'irc.example.net', nick: 'me', ...network },
    };
  }

  it('moves a password out of the config and into the store', async () => {
    const store = new LoginStore(file, cipher());
    const result = await migrateCredentials(
      old({ sasl: { account: 'acct', password: 'hunter2' } }),
      store,
    );
    expect(result.changed).toBe(true);
    expect(JSON.stringify(result.config)).not.toContain('hunter2');
    expect(store.find('irc.example.net')).toMatchObject({ nick: 'me', account: 'acct' });
    expect(await store.password('irc.example.net')).toBe('hunter2');
  });

  it('says so when two different passwords were set', async () => {
    const store = new LoginStore(file, cipher());
    const { notice } = await migrateCredentials(
      old({ sasl: { account: 'me', password: 'one' }, nickserv: { password: 'two' } }),
      store,
    );
    expect(notice).toMatch(/SASL one was kept/);
    expect(await store.password('irc.example.net')).toBe('one');
  });

  it('leaves everything in place when nothing can be encrypted', async () => {
    const store = new LoginStore(file, cipher({ available: async () => false }));
    const config = old({ nickserv: { password: 'hunter2' } });
    expect(await migrateCredentials(config, store)).toEqual({ config, changed: false });
    expect(store.list()).toEqual([]);
  });

  it('does not replace a login that is already there', async () => {
    const store = await stored();
    const result = await migrateCredentials(old({ nickserv: { password: 'older' } }), store);
    expect(result.config.network.nickserv).toBeUndefined();
    expect(await store.password('irc.example.net')).toBe('hunter2');
  });
});
