/**
 * Saved logins, one per server, with their passwords encrypted.
 *
 * Kept in a file of its own so that `config.json` holds no secrets and the settings the
 * renderer sends back cannot overwrite any. The encryption itself is handed in: the
 * desktop app uses the operating system's through Electron, and tests use a stand-in.
 *
 * A login belongs to exactly one host name. That is the point of the whole thing: opening
 * a link to some other server must never send it a password.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { DraftConfig } from './configFile.js';
import type { Credentials } from '../irc/client.js';

export interface Cipher {
  /** False when the system offers no real protection, in which case nothing is saved. */
  available(): Promise<boolean>;
  encrypt(text: string): Promise<string>;
  decrypt(data: string): Promise<{ text: string; stale: boolean }>;
}

const LoginFieldsSchema = z.object({
  host: z.string().trim().min(1, 'Enter a server.').regex(/^\S+$/, 'A server name has no spaces.'),
  nick: z.string().trim().min(1, 'Enter a nickname.').regex(/^\S+$/, 'A nickname has no spaces.'),
  /** `auto` prefers SASL and falls back to NickServ. */
  method: z.enum(['auto', 'sasl', 'nickserv']).default('auto'),
  /** The account to log in to, when it is not called the same as the nick. */
  account: z.string().trim().regex(/^\S*$/, 'An account name has no spaces.').optional(),
  service: z.string().trim().regex(/^\S*$/, 'A service name has no spaces.').optional(),
  regainNick: z.boolean().default(true),
});

const StoredLoginSchema = LoginFieldsSchema.extend({
  /** Encrypted, base64. Absent when the user wants to be asked each time. */
  password: z.string().optional(),
  /** The user agreed to send this password over a connection others could read. */
  allowInsecure: z.boolean().optional(),
  lastLogin: z.object({ at: z.number(), ok: z.boolean(), reason: z.string().optional() }).optional(),
});

const FileSchema = z.object({
  version: z.literal(1),
  logins: z.array(StoredLoginSchema).default([]),
  /** Servers where the user said the registered nick is not theirs, lower-cased. */
  notMine: z.array(z.string()).default([]),
});

export type LoginFields = z.infer<typeof LoginFieldsSchema>;
type StoredLogin = z.infer<typeof StoredLoginSchema>;

/** What the renderer gets to see: everything but the password. */
export interface LoginView extends LoginFields {
  hasPassword: boolean;
  lastLogin?: { at: number; ok: boolean; reason?: string };
}

export interface SaveLoginRequest {
  /** The host being edited, when that is not a new login; the host itself may change. */
  original?: string;
  login: LoginFields;
  /** Left out to keep the one already saved. */
  password?: string;
  savePassword: boolean;
}

export const isSameHost = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

export function parseLoginFields(input: unknown): LoginFields {
  const parsed = LoginFieldsSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Invalid login.');
  const { account, service, ...rest } = parsed.data;
  return { ...rest, ...(account ? { account } : {}), ...(service ? { service } : {}) };
}

export function checkPassword(method: LoginFields['method'], password: string): void {
  if (/[\r\n\0]/.test(password)) throw new Error('A password cannot contain line breaks.');
  // NickServ takes its arguments separated by spaces and offers no way to quote one.
  if (method !== 'sasl' && /\s/.test(password)) {
    throw new Error('NickServ cannot take a password with spaces in it.');
  }
}

/** The credentials the IRC client needs for a login. */
export function credentialsFor(login: LoginFields, password: string): Credentials {
  return {
    ...(login.method !== 'nickserv'
      ? { sasl: { account: login.account ?? login.nick, password } }
      : {}),
    ...(login.method !== 'sasl'
      ? {
          nickserv: {
            password,
            ...(login.account ? { account: login.account } : {}),
            ...(login.service ? { service: login.service } : {}),
          },
        }
      : {}),
  };
}

export class LoginStore {
  private logins: StoredLogin[] = [];
  private notMine: string[] = [];
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
  ) {}

  /**
   * Read the file. One that cannot be read is moved aside rather than overwritten by the
   * next save, and reported by throwing; the store is usable, and empty, afterwards.
   */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      const data = FileSchema.parse(JSON.parse(text));
      this.logins = data.logins;
      this.notMine = data.notMine;
    } catch {
      const aside = `${this.file}.unreadable`;
      await rename(this.file, aside);
      throw new Error(`The saved logins could not be read. The file was moved to ${aside}.`);
    }
  }

  list(): LoginView[] {
    return this.logins.map(({ password, allowInsecure: _allowed, ...rest }) => ({
      ...rest,
      hasPassword: password !== undefined,
    }));
  }

  find(host: string): LoginView | undefined {
    return this.list().find((login) => isSameHost(login.host, host));
  }

  canSavePasswords(): Promise<boolean> {
    return this.cipher.available();
  }

  async save(request: SaveLoginRequest): Promise<void> {
    const login = parseLoginFields(request.login);
    const { original, savePassword } = request;
    const typed = request.password || undefined;
    if (typed) checkPassword(login.method, typed);

    const existing = original === undefined ? undefined : this.stored(original);
    const clash = this.stored(login.host);
    if (clash && clash !== existing) {
      throw new Error(`There is already a login for ${login.host}.`);
    }

    let password: string | undefined;
    if (savePassword) {
      if (typed) {
        if (!(await this.cipher.available())) {
          throw new Error(
            'This system cannot encrypt the password, so it will not be saved. ' +
              'Turn off "Save password" to be asked when connecting.',
          );
        }
        password = await this.cipher.encrypt(typed);
      } else {
        password = existing?.password;
        if (!password) throw new Error('Enter a password.');
        if (!isSameHost(existing!.host, login.host)) {
          // Otherwise renaming the server would hand its password to another one.
          throw new Error('Enter the password again when changing the server.');
        }
        if (login.method !== existing!.method) {
          checkPassword(login.method, (await this.cipher.decrypt(password)).text);
        }
      }
    }

    const next: StoredLogin = { ...login, ...(password ? { password } : {}) };
    if (existing && isSameHost(existing.host, login.host)) {
      if (existing.allowInsecure) next.allowInsecure = true;
      if (existing.lastLogin && !typed) next.lastLogin = existing.lastLogin;
    }
    this.logins = existing
      ? this.logins.map((one) => (one === existing ? next : one))
      : [...this.logins, next];
    this.notMine = this.notMine.filter((host) => !isSameHost(host, login.host));
    await this.write();
  }

  async remove(host: string): Promise<void> {
    this.logins = this.logins.filter((login) => !isSameHost(login.host, host));
    await this.write();
  }

  /**
   * The saved password, or undefined when there is none or it cannot be decrypted, which
   * is what happens when the file was copied from another computer or user account.
   */
  async password(host: string): Promise<string | undefined> {
    const login = this.stored(host);
    const data = login?.password;
    if (!login || !data) return undefined;
    try {
      const { text, stale } = await this.cipher.decrypt(data);
      if (stale) {
        // The system has changed its key; keep up while the old one still works.
        const renewed = await this.cipher.encrypt(text);
        if (login.password === data) {
          login.password = renewed;
          await this.write();
        }
      }
      return text;
    } catch {
      return undefined;
    }
  }

  allowsInsecure(host: string): boolean {
    return this.stored(host)?.allowInsecure === true;
  }

  async allowInsecure(host: string): Promise<void> {
    const login = this.stored(host);
    if (!login) return;
    login.allowInsecure = true;
    await this.write();
  }

  async recordOutcome(host: string, ok: boolean, reason?: string): Promise<void> {
    const login = this.stored(host);
    if (!login) return;
    login.lastLogin = { at: Date.now(), ok, ...(reason ? { reason } : {}) };
    await this.write();
  }

  isNotMine(host: string): boolean {
    return this.notMine.some((one) => isSameHost(one, host));
  }

  async markNotMine(host: string): Promise<void> {
    if (this.isNotMine(host)) return;
    this.notMine = [...this.notMine, host.trim().toLowerCase()];
    await this.write();
  }

  private stored(host: string): StoredLogin | undefined {
    return this.logins.find((login) => isSameHost(login.host, host));
  }

  /** One write at a time, each through a temporary file so a crash cannot truncate it. */
  private write(): Promise<void> {
    const next = this.writing.then(async () => {
      const data = { version: 1, logins: this.logins, notMine: this.notMine };
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(temporary, this.file);
    });
    this.writing = next.catch(() => {});
    return next;
  }
}

/** The config without any password in it, which is all the renderer is ever sent. */
export function withoutCredentials(config: DraftConfig): DraftConfig {
  const { sasl: _sasl, nickserv: _nickserv, ...network } = config.network;
  return { ...config, network };
}

export interface MigrationResult {
  config: DraftConfig;
  /** True when the config changed and has to be written back. */
  changed: boolean;
  /** Something the user should know about. */
  notice?: string;
}

/**
 * Move passwords that earlier versions kept readable in `config.json` into the store.
 *
 * They become the login for the configured server only. Without encryption nothing is
 * moved and nothing is lost: the config stays as it is until it can be done properly.
 */
export async function migrateCredentials(
  config: DraftConfig,
  store: LoginStore,
): Promise<MigrationResult> {
  const { sasl, nickserv, host, nick } = config.network;
  if (!sasl && !nickserv) return { config, changed: false };

  const password = sasl?.password || nickserv?.password;
  if (!password) return { config: withoutCredentials(config), changed: true };
  if (host.trim() === '' || !(await store.canSavePasswords())) return { config, changed: false };

  const known = store.find(host);
  if (known?.hasPassword) return { config: withoutCredentials(config), changed: true };

  const method =
    sasl?.password && nickserv?.password ? 'auto' : sasl?.password ? 'sasl' : 'nickserv';
  const account = (method === 'nickserv' ? nickserv?.account : sasl?.account)?.trim();
  await store.save({
    ...(known ? { original: known.host } : {}),
    login: known ?? {
      host,
      nick: nick.trim() || 'fastxdcc',
      // SASL alone used to be the only choice made; NickServ costs nothing as a fallback.
      method: method === 'sasl' && !/\s/.test(password) ? 'auto' : method,
      ...(account && account !== nick ? { account } : {}),
      ...(nickserv?.service ? { service: nickserv.service } : {}),
      regainNick: true,
    },
    password,
    savePassword: true,
  });

  const differed =
    sasl?.password && nickserv?.password && sasl.password !== nickserv.password
      ? ' Two different passwords were set; the SASL one was kept.'
      : '';
  return {
    config: withoutCredentials(config),
    changed: true,
    notice: `The password for ${host} is now stored encrypted, under Logins in the settings.${differed}`,
  };
}
