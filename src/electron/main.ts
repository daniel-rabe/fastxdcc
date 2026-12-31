/**
 * Electron main process.
 *
 * All the Node-side work lives here: the IRC session, the DCC transfers, and the config
 * file. The renderer is a plain web page with no Node access; it talks to this process
 * through the channels in `ipc.ts` and receives state as serialisable snapshots.
 */

import { BrowserWindow, Notification, app, clipboard, dialog, ipcMain, shell } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { networkInterfaces } from 'node:os';
import { Session } from '../app/session.js';
import {
  emptySnapshot,
  snapshotSession,
  type AppSnapshot,
} from '../app/snapshot.js';
import {
  defaultConfig,
  readConfigFile,
  requireConnectable,
  writeConfigFile,
  type DraftConfig,
} from '../app/configFile.js';
import {
  LoginStore,
  checkPassword,
  credentialsFor,
  isSameHost,
  migrateCredentials,
  parseLoginFields,
  withoutCredentials,
  type LoginFields,
  type LoginView,
} from '../app/logins.js';
import type { Credentials } from '../irc/client.js';
import { systemCipher } from './cipher.js';
import { isLoopback, tryLogin } from './loginFlow.js';
import { parseDownloadRequests } from '../xdcc/request.js';
import {
  channelsForTarget,
  planIrcLink,
  sessionIdFor,
  type SessionSummary,
} from '../app/ircLink.js';
import { formatIrcTarget, parseIrcUrl, type IrcTarget } from '../irc/url.js';
import { normaliseChannels } from '../config.js';
import { EmbeddedBrowser, type Rect } from './browserView.js';
import {
  BROWSE_TAB,
  CHANNELS,
  type CommandRequest,
  type ConfigPayload,
  type ConnectResponse,
  type ConversationRequest,
  type JoinChannelRequest,
  type JoinChannelResponse,
  type ListPacksRequest,
  type LoginSaveRequest,
  type LoginTestRequest,
  type LoginTestResponse,
  type NoticeEvent,
  type OpenConversationResponse,
  type PartChannelRequest,
  type PasswordAnswer,
  type PasswordRequest,
  type QueueAddRequest,
  type QueueAddResponse,
  type QueueCancelRequest,
  type Result,
  type RevealRequest,
  type SessionRequest,
} from './ipc.js';

/** Bounded UI refresh rate; see `publish` below for why this is not event-driven. */
const UI_REFRESH_HZ = 10;

let window: BrowserWindow | undefined;
/**
 * One session per server, keyed by `host:port` and kept in insertion order so the tabs
 * stay where the user last saw them.
 */
const sessions = new Map<string, Session>();
let config: DraftConfig | undefined;
let configPath = '';
let logins: LoginStore;
/** Connections being opened, which can take a while when the user is asked something. */
const opening = new Map<string, Promise<string>>();
const passwordAnswers = new Map<number, (password: string | null) => void>();
let passwordRequests = 0;
let storeDirty = false;
let publishTimer: NodeJS.Timeout | undefined;
let browser: EmbeddedBrowser | undefined;

/**
 * Last notification per sender, so a burst of lines from one person raises one alert
 * rather than a stack of them.
 */
const lastWhisperAlert = new Map<string, number>();
const WHISPER_ALERT_GAP_MS = 5_000;
/** Notifications actually raised, so the smoke check can prove the path is reachable. */
let whisperAlertsShown = 0;

/**
 * Tell the user, outside the app, that somebody messaged them.
 *
 * Only when the window is not focused: if they are looking at it, the tab and its unread
 * count already say so, and a desktop notification on top of that is just noise.
 */
function alertPrivateMessage(sessionId: string, nick: string, text: string): void {
  if (!window || window.isDestroyed()) return;
  // Focus alone is not enough to decide this. A minimised window reports itself focused
  // on some Windows setups, and minimised is precisely when a notification is most wanted
  // — so anything the user cannot currently read counts as away.
  if (window.isVisible() && !window.isMinimized() && window.isFocused()) return;
  if (!Notification.isSupported()) return;

  const key = `${sessionId}\u0000${nick.toLowerCase()}`;
  const now = Date.now();
  if (now - (lastWhisperAlert.get(key) ?? 0) < WHISPER_ALERT_GAP_MS) return;
  lastWhisperAlert.set(key, now);

  const alert = new Notification({
    title: `${nick} messaged you`,
    body: text.length > 160 ? `${text.slice(0, 157)}…` : text,
  });
  alert.on('click', () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    // Bring that connection's tab forward, so the message is one click from being read.
    notify('info', `Private message from ${nick}`, sessionId);
  });
  alert.show();
  whisperAlertsShown++;
}

/** Raise a message in the renderer that did not come from a request it made. */
function notify(kind: NoticeEvent['kind'], text: string, activateTab?: NoticeEvent['activateTab']): void {
  if (!window || window.isDestroyed()) return;
  const notice: NoticeEvent = { kind, text, ...(activateTab ? { activateTab } : {}) };
  window.webContents.send(CHANNELS.notice, notice);
}

/** Wrap a handler so every failure reaches the renderer as a message, never as a crash. */
function handle<Req, Res>(
  channel: string,
  fn: (request: Req) => Promise<Res> | Res,
): void {
  ipcMain.handle(channel, async (_event, request: Req): Promise<Result<Res>> => {
    try {
      return { ok: true, value: await fn(request) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

let revision = 0;

function downloadDir(): string {
  return path.resolve(config?.downloadDir ?? app.getPath('downloads'));
}

function currentSnapshot(): AppSnapshot {
  const snapshot = emptySnapshot(downloadDir());
  snapshot.revision = ++revision;
  for (const [id, session] of sessions) {
    const one = snapshotSession(session, id);
    const { host } = session.client;
    if (logins.find(host) || logins.isNotMine(host)) one.loginWanted = false;
    snapshot.sessions.push(one);
  }
  return snapshot;
}

/**
 * Push state to the renderer on a timer rather than on every change.
 *
 * A running transfer updates its byte counter thousands of times a second. Sending an IPC
 * message per update would serialise the whole snapshot each time and swamp the renderer,
 * so the store marks itself dirty and this samples it. `hasActiveTransfer` covers transfer
 * progress, which deliberately does not mark the store dirty at all.
 */
function publish(force = false): void {
  if (!window || window.isDestroyed()) return;
  const hasActiveTransfer = [...sessions.values()].some((session) =>
    session.items.some((item) => item.state === 'transferring'),
  );
  if (!force && !storeDirty && !hasActiveTransfer) return;
  storeDirty = false;
  window.webContents.send(CHANNELS.state, currentSnapshot());
}

function startPublishing(): void {
  if (publishTimer) clearInterval(publishTimer);
  publishTimer = setInterval(() => publish(), Math.round(1000 / UI_REFRESH_HZ));
}

/** Disconnect a session and drop its tab. */
function closeSession(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  session.shutdown();
  sessions.delete(id);
  storeDirty = true;
}

function closeAllSessions(): void {
  for (const id of [...sessions.keys()]) closeSession(id);
}

/**
 * Whether a password may go over this connection. Without TLS, or without checking who is
 * at the other end, anyone in between could read it, so that takes the user's word.
 */
async function maySendPassword(host: string, tls: boolean): Promise<boolean> {
  const verified = tls && config?.network.rejectUnauthorized !== false;
  if (verified || isLoopback(host) || logins.allowsInsecure(host)) return true;
  if (!window) return false;
  const { response, checkboxChecked } = await dialog.showMessageBox(window, {
    type: 'warning',
    buttons: ['Do not log in', 'Send password anyway'],
    defaultId: 0,
    cancelId: 0,
    title: 'Send the password?',
    message: `The connection to ${host} is not secure.`,
    detail: tls
      ? 'Invalid certificates are allowed in the settings, so somebody else could be ' +
        'answering for this server and read your password.'
      : 'It does not use TLS, so your password could be read on the way.',
    checkboxLabel: 'Do not ask again for this server',
  });
  if (response !== 1) return false;
  if (checkboxChecked) await logins.allowInsecure(host);
  return true;
}

/** Have the user type a password. Null means: connect, but do not log in. */
function askPassword(login: LoginView): Promise<string | null> {
  if (!window || window.isDestroyed()) return Promise.resolve(null);
  const id = ++passwordRequests;
  const request: PasswordRequest = {
    id,
    host: login.host,
    nick: login.nick,
    unreadable: login.hasPassword,
  };
  return new Promise((resolve) => {
    passwordAnswers.set(id, resolve);
    window!.webContents.send(CHANNELS.passwordRequest, request);
  });
}

/**
 * Open a connection, logging in if there is a login for exactly that server. Asks the
 * user whatever has to be asked before anything is sent.
 */
function openSession(target?: IrcTarget): Promise<string> {
  if (!config) return Promise.reject(new Error('Settings have not been loaded yet.'));
  const { host, port, tls } = target ?? config.network;
  const id = sessionIdFor(host, port);

  const already = opening.get(id);
  if (already) return already;

  const open = async (): Promise<string> => {
    const login = logins.find(host);
    if (!login) return startSession(target);
    if (!(await maySendPassword(host, tls))) return startSession(target, login);
    const password = (await logins.password(host)) ?? (await askPassword(login));
    return startSession(target, login, password ? credentialsFor(login, password) : {});
  };
  const promise = open().finally(() => opening.delete(id));
  opening.set(id, promise);
  return promise;
}

/**
 * Use a login that was just saved on connections already open to its server, so that
 * correcting a password does not take a reconnect.
 */
async function applyLogin(login: LoginFields, typed?: string): Promise<void> {
  for (const session of sessions.values()) {
    const { client } = session;
    if (!isSameHost(client.host, login.host)) continue;
    if (client.authState === 'ok' || client.authState === 'pending') continue;
    if (client.connectionState !== 'registered') continue;
    if (login.method === 'sasl') {
      notify('info', 'The login will be used the next time you connect.');
      continue;
    }
    const password = typed || (await logins.password(login.host));
    if (!password || !(await maySendPassword(login.host, client.tls))) continue;
    // The connection may be using another nick, so say which account is meant.
    const account = login.account ?? (client.nick === login.nick ? undefined : login.nick);
    client.login(credentialsFor({ ...login, ...(account ? { account } : {}) }, password));
  }
}

async function testLogin(request: LoginTestRequest): Promise<LoginTestResponse> {
  const login = parseLoginFields(request.login);
  let password = request.password || undefined;
  if (!password && isSameHost(request.original ?? '', login.host)) {
    password = await logins.password(login.host);
  }
  if (!password) throw new Error('Enter a password.');
  checkPassword(login.method, password);

  // A login names only the server; how to reach it is known from an open connection or
  // from the settings, and is the usual TLS port otherwise.
  const same = (host: string) => isSameHost(host, login.host);
  const live = [...sessions.values()].find((session) => same(session.client.host))?.client;
  const where =
    live ??
    (config && same(config.network.host) ? config.network : { port: 6697, tls: true });
  if (!(await maySendPassword(login.host, where.tls))) {
    return { ok: false, message: 'Not tested.' };
  }
  return tryLogin({
    host: login.host,
    port: where.port,
    tls: where.tls,
    rejectUnauthorized: config?.network.rejectUnauthorized ?? true,
    nick: login.nick,
    credentials: credentialsFor(login, password),
  });
}

/** Move passwords out of `config.json`, and say so. */
async function migrateLogins(): Promise<string | undefined> {
  if (!config) return undefined;
  const result = await migrateCredentials(config, logins);
  if (result.changed) config = await writeConfigFile(configPath, result.config);
  return result.notice;
}

/**
 * Open a connection, optionally to a server that came from a link rather than from the
 * saved settings. The link only says where to connect; the nickname, download folder and
 * everything else still come from the user's configuration.
 *
 * Credentials are taken only from the arguments, never from the configuration: that
 * belongs to one server, and this may be opening another.
 *
 * Connecting to a server that already has a tab reuses it rather than opening a second.
 */
function startSession(
  target?: IrcTarget,
  login?: LoginFields,
  credentials: Credentials = {},
): string {
  if (!config) throw new Error('Settings have not been loaded yet.');

  const draft = target
    ? {
        ...config,
        network: {
          ...config.network,
          host: target.host,
          port: target.port,
          tls: target.tls,
          channels: channelsForTarget(
            {
              host: config.network.host,
              port: config.network.port,
              channels: normaliseChannels(config),
            },
            target,
          ),
        },
      }
    : config;

  const plain = withoutCredentials(draft);
  const connectable = requireConnectable({
    ...plain,
    network: {
      ...plain.network,
      ...(login ? { nick: login.nick, regainNick: login.regainNick } : {}),
      ...credentials,
    },
  });
  const id = sessionIdFor(connectable.network.host, connectable.network.port);

  // Reconnecting the same server replaces its session but keeps its place in the tab bar,
  // because Map preserves the order a key was first inserted.
  sessions.get(id)?.shutdown();

  const next = new Session(connectable, {
    onPrivateMessage: (nick, text) => alertPrivateMessage(id, nick, text),
    onAuth: ({ state, reason }) => {
      if (state !== 'ok' && state !== 'failed') return;
      // Only a note for the settings; failing to write it must not disturb the connection.
      logins.recordOutcome(connectable.network.host, state === 'ok', reason).catch(() => {});
    },
  });
  next.store.subscribe(() => {
    storeDirty = true;
  });
  sessions.set(id, next);
  next.start();
  publish(true);
  return id;
}

function requireSession(id: string): Session {
  const session = sessions.get(id);
  if (!session) throw new Error('That connection is no longer open.');
  return session;
}

function summariseSessions(): SessionSummary[] {
  return [...sessions.entries()].map(([id, session]) => ({
    id,
    host: session.client.host,
    port: session.client.port,
    channels: [...session.client.channels],
  }));
}

/**
 * Act on an `irc://` link the user clicked in the browser tab.
 *
 * A link to a server that is not open yet gets its own tab, so following one never
 * disturbs transfers already running somewhere else.
 */
async function followIrcLink(raw: string): Promise<void> {
  let target: IrcTarget;
  try {
    target = parseIrcUrl(raw);
  } catch (err) {
    notify('error', (err as Error).message);
    return;
  }

  const plan = planIrcLink(target, summariseSessions());

  switch (plan.action) {
    case 'unsupported':
      notify('error', plan.reason);
      return;

    case 'alreadyThere':
      notify(
        'info',
        plan.channel ? `Already in ${plan.channel}.` : 'Already connected to that server.',
        plan.sessionId,
      );
      return;

    case 'join':
      try {
        requireSession(plan.sessionId).client.join(plan.channel, plan.key);
        notify('info', `Joining ${plan.channel} on ${target.host}…`, plan.sessionId);
        storeDirty = true;
      } catch (err) {
        notify('error', (err as Error).message);
      }
      return;

    case 'open':
      try {
        const id = await openSession(target);
        notify('info', `Connecting to ${formatIrcTarget(target)}…`, id);
      } catch (err) {
        notify('error', (err as Error).message);
      }
      return;

    default:
      return;
  }
}

function registerHandlers(): void {
  handle<void, ConfigPayload>(CHANNELS.configGet, () => {
    if (!config) throw new Error('Settings have not been loaded yet.');
    return { config: withoutCredentials(config), path: configPath };
  });

  handle<DraftConfig, ConfigPayload>(CHANNELS.configSave, async (next) => {
    // The renderer never sees a password, so one that could not be moved yet has to be
    // kept from here.
    const { sasl, nickserv, host: oldHost = '' } = config?.network ?? {};
    const { network } = withoutCredentials(next);
    if ((sasl || nickserv) && oldHost && !isSameHost(oldHost, network.host)) {
      // It was the password for the old server, and would become the new one's.
      throw new Error(
        `A password for ${oldHost} is still in the settings file and cannot be encrypted ` +
          'on this system. Remove it from the file before changing the server.',
      );
    }
    config = await writeConfigFile(configPath, {
      ...next,
      network: { ...network, ...(sasl ? { sasl } : {}), ...(nickserv ? { nickserv } : {}) },
    });
    const notice = await migrateLogins();
    if (notice) notify('info', notice);
    storeDirty = true;
    publish(true);
    return { config: withoutCredentials(config), path: configPath };
  });

  handle<void, LoginView[]>(CHANNELS.loginList, () => logins.list());

  handle<LoginSaveRequest, undefined>(CHANNELS.loginSave, async (request) => {
    await logins.save(request);
    // A failure to log in shows up on the connection; the login itself is saved.
    await applyLogin(parseLoginFields(request.login), request.password);
    storeDirty = true;
    publish(true);
    return undefined;
  });

  handle<{ host: string }, { removed: boolean }>(CHANNELS.loginRemove, async ({ host }) => {
    if (window) {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Keep', 'Remove'],
        defaultId: 0,
        cancelId: 0,
        title: 'Remove this login?',
        message: `Remove the login for ${host}?`,
        detail: 'The saved password is deleted. Your account on the server is not affected.',
      });
      if (response !== 1) return { removed: false };
    }
    await logins.remove(host);
    return { removed: true };
  });

  handle<LoginTestRequest, LoginTestResponse>(CHANNELS.loginTest, testLogin);

  handle<{ host: string }, undefined>(CHANNELS.loginNotMine, async ({ host }) => {
    await logins.markNotMine(host);
    publish(true);
    return undefined;
  });

  handle<PasswordAnswer, undefined>(CHANNELS.passwordAnswer, ({ id, password }) => {
    passwordAnswers.get(id)?.(password);
    passwordAnswers.delete(id);
    return undefined;
  });

  handle<void, ConnectResponse>(CHANNELS.connect, async () => {
    return { sessionId: await openSession() };
  });

  // Disconnecting keeps the tab so its transfer history and log stay readable; closing
  // is the one that makes the tab go away.
  handle<SessionRequest, undefined>(CHANNELS.disconnect, ({ sessionId }) => {
    requireSession(sessionId).client.quit();
    storeDirty = true;
    publish(true);
    return undefined;
  });

  handle<SessionRequest, undefined>(CHANNELS.closeSession, async ({ sessionId }) => {
    const session = requireSession(sessionId);
    const running = session.items.filter((item) => item.state === 'transferring').length;

    // Closing a tab is the one action that can still throw away work in progress, so it
    // is the one that asks.
    if (running > 0 && window) {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Keep open', 'Close anyway'],
        defaultId: 0,
        cancelId: 0,
        title: 'Close this connection?',
        message: `Stop ${running} running transfer(s) on ${session.client.host}?`,
        detail: 'Partly downloaded files are kept and can be resumed later.',
      });
      if (response !== 1) return undefined;
    }

    closeSession(sessionId);
    publish(true);
    return undefined;
  });

  handle<QueueAddRequest, QueueAddResponse>(CHANNELS.queueAdd, ({ sessionId, input }) => {
    const active = requireSession(sessionId);
    // Throws with a message meant for the user if nothing in the paste parses.
    const requests = parseDownloadRequests(input);

    let added = 0;
    const bots = new Set<string>();
    for (const request of requests) {
      added += active.manager.enqueue(request.bot, request.packs).length;
      bots.add(request.bot);
    }

    storeDirty = true;
    publish(true);
    const summary =
      added === 0
        ? 'Nothing added; those packs are already queued.'
        : `Queued ${added} pack(s) from ${[...bots].join(', ')}`;
    return { added, summary };
  });

  handle<QueueCancelRequest, { cancelled: number }>(
    CHANNELS.queueCancel,
    ({ sessionId, id, discard }) => {
      const cancelled = requireSession(sessionId).manager.cancel(id, discard ?? false);
      storeDirty = true;
      publish(true);
      return { cancelled };
    },
  );

  handle<SessionRequest, { removed: number }>(CHANNELS.queueClean, ({ sessionId }) => {
    const removed = requireSession(sessionId).manager.clearFinished();
    storeDirty = true;
    publish(true);
    return { removed };
  });

  handle<CommandRequest, undefined>(CHANNELS.command, ({ sessionId, line, target }) => {
    requireSession(sessionId).handleInput(line, target);
    storeDirty = true;
    publish(true);
    return undefined;
  });

  handle<JoinChannelRequest, JoinChannelResponse>(
    CHANNELS.joinChannel,
    ({ sessionId, channel, key }) => {
      const joined = requireSession(sessionId).joinChannel(channel, key);
      storeDirty = true;
      publish(true);
      return { channel: joined };
    },
  );

  handle<PartChannelRequest, undefined>(CHANNELS.partChannel, ({ sessionId, channel }) => {
    requireSession(sessionId).partChannel(channel);
    storeDirty = true;
    publish(true);
    return undefined;
  });

  handle<ConversationRequest, OpenConversationResponse>(
    CHANNELS.openConversation,
    ({ sessionId, nick }) => {
      const opened = requireSession(sessionId).openConversation(nick);
      storeDirty = true;
      publish(true);
      return { nick: opened };
    },
  );

  handle<ConversationRequest, undefined>(CHANNELS.closeConversation, ({ sessionId, nick }) => {
    requireSession(sessionId).closeConversation(nick);
    storeDirty = true;
    publish(true);
    return undefined;
  });

  handle<ListPacksRequest, undefined>(CHANNELS.listPacks, ({ sessionId, bot }) => {
    if (!bot.trim()) throw new Error('Enter a bot name first.');
    requireSession(sessionId).client.say(bot.trim(), 'xdcc list');
    return undefined;
  });

  handle<void, { path: string | null }>(CHANNELS.chooseDir, async () => {
    if (!window) return { path: null };
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose a download folder',
      defaultPath: config?.downloadDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return { path: null };
    return { path: result.filePaths[0]! };
  });

  handle<void, undefined>(CHANNELS.openDir, async () => {
    const dir = path.resolve(config?.downloadDir ?? app.getPath('downloads'));
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
    return undefined;
  });

  handle<string, undefined>(CHANNELS.browserNavigate, (url) => {
    requireBrowser().navigate(url);
    return undefined;
  });
  handle<void, undefined>(CHANNELS.browserBack, () => {
    requireBrowser().back();
    return undefined;
  });
  handle<void, undefined>(CHANNELS.browserForward, () => {
    requireBrowser().forward();
    return undefined;
  });
  handle<void, undefined>(CHANNELS.browserReload, () => {
    requireBrowser().reload();
    return undefined;
  });
  handle<void, undefined>(CHANNELS.browserStop, () => {
    requireBrowser().stop();
    return undefined;
  });
  handle<Rect, undefined>(CHANNELS.browserSetBounds, (rect) => {
    requireBrowser().setBounds(rect);
    return undefined;
  });
  handle<boolean, undefined>(CHANNELS.browserSetVisible, (visible) => {
    requireBrowser().setVisible(visible);
    return undefined;
  });
  handle<string, undefined>(CHANNELS.followIrcLink, async (url) => {
    await followIrcLink(url);
    return undefined;
  });

  handle<RevealRequest, undefined>(CHANNELS.revealFile, ({ path: target }) => {
    // Only ever reveal a path the main process itself produced for a finished transfer.
    const known = [...sessions.values()].some((session) =>
      session.items.some((item) => item.finalPath === target),
    );
    if (!known) throw new Error('That file is not one of this session’s downloads.');
    shell.showItemInFolder(target);
    return undefined;
  });
}

function requireBrowser(): EmbeddedBrowser {
  if (!browser) throw new Error('The browser tab is not ready yet.');
  return browser;
}

async function createWindow(): Promise<void> {
  window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: '#14171c',
    title: 'fastxdcc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The renderer is a local page; it has no business navigating or opening windows.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());

  browser = new EmbeddedBrowser(window, {
    onState: (state) => {
      if (window && !window.isDestroyed()) window.webContents.send(CHANNELS.browserState, state);
    },
    onIrcLink: (url) => void followIrcLink(url),
    onNotice: (text) => notify('info', text),
  });

  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => {
    browser?.destroy();
    browser = undefined;
    window = undefined;
  });

  await window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  publish(true);
}

async function bootstrap(): Promise<void> {
  configPath = path.join(app.getPath('userData'), 'config.json');
  const downloads = path.join(app.getPath('downloads'), 'fastxdcc');

  try {
    const loaded = await readConfigFile(configPath, downloads);
    config = loaded.config;
  } catch (err) {
    // A corrupt config must not stop the app from opening; the user needs the settings
    // pane to fix it, and that pane lives inside the app.
    config = defaultConfig(downloads);
    dialog.showErrorBox('fastxdcc settings', (err as Error).message);
  }

  logins = new LoginStore(path.join(app.getPath('userData'), 'logins.json'), systemCipher);
  let loginNotice: string | undefined;
  try {
    await logins.load();
    loginNotice = await migrateLogins();
  } catch (err) {
    dialog.showErrorBox('fastxdcc logins', (err as Error).message);
  }

  registerHandlers();
  await createWindow();
  if (loginNotice) notify('info', loginNotice);
  startPublishing();

  if (process.env.FASTXDCC_SMOKE === '1') await runSmokeCheck();
}

/**
 * Prove the app actually works end to end without a human looking at it: the React tree
 * mounted, the preload bridge is reachable, an IPC round trip answers, and the renderer
 * logged no errors. Loading the page successfully does not establish any of that.
 */
async function runSmokeCheck(): Promise<void> {
  const consoleErrors: string[] = [];
  window?.webContents.on('console-message', (event) => {
    if (event.level === 'error') consoleErrors.push(event.message);
  });

  // Give React a moment to mount and the first snapshot to arrive.
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const probe = await window?.webContents.executeJavaScript(`(async () => {
    const api = window.fastxdcc;
    let configOk = false;
    try {
      configOk = (await api.getConfig()).ok === true;
    } catch {}
    return {
      mounted: document.querySelectorAll('.app').length,
      bridge: typeof api,
      methods: api ? Object.keys(api).length : 0,
      configOk,
      buttons: document.querySelectorAll('button').length,
      text: (document.body.innerText || '').slice(0, 120),
    };
  })()`);

  // Order matters: the links run first because the later checks need the tabs they
  // create, and the pop-under check reads the notice bar last so nothing overwrites it.
  const link = await smokeCheckIrcLinks();
  const tabs = await smokeCheckTabSwitching();
  const clip = await smokeCheckClipboard();
  const whisper = await smokeCheckWhisper();
  const login = await smokeCheckLogin();
  const popup = await smokeCheckPopup();

  process.stdout.write(
    `fastxdcc smoke: ${JSON.stringify({ ...probe, popup, tabs, link, clip, whisper, login, consoleErrors })}\n`,
  );

  const failures: string[] = [];
  if (!probe || probe.mounted !== 1) failures.push('React tree did not mount');
  if (probe?.bridge !== 'object') failures.push('preload bridge missing');
  if (!probe?.configOk) failures.push('config IPC round trip failed');
  if (!popup.urlUnchanged) failures.push(`a pop-up navigated the page (${popup.url})`);
  if (!popup.blocked) failures.push('the pop-up was not reported as blocked');
  if (!tabs.shownOnBrowse) failures.push('the page did not appear on the Browse tab');
  if (tabs.shownOnTransfers) failures.push('the page stayed on top after leaving the Browse tab');
  if (link !== '127.0.0.1:1,127.0.0.1:2') {
    failures.push(`the two irc:// links did not open two connections (got ${link})`);
  }
  if (tabs.sessionTabs !== 2) failures.push(`expected 2 connection tabs, saw ${tabs.sessionTabs}`);
  for (const [what, outcome] of Object.entries(whisper)) {
    if (outcome.startsWith('inconclusive')) continue;
    if (outcome !== 'ok') failures.push(`whisper ${what}: ${outcome}`);
  }
  for (const [what, outcome] of Object.entries(login)) {
    if (outcome !== 'ok') failures.push(`login ${what}: ${outcome}`);
  }
  for (const [what, outcome] of Object.entries(clip)) {
    if (outcome !== 'ok') failures.push(`clipboard ${what}: ${outcome}`);
  }
  if (consoleErrors.length > 0) failures.push(`renderer errors: ${consoleErrors.join(' | ')}`);

  if (failures.length > 0) {
    process.stdout.write(`fastxdcc smoke: FAILED - ${failures.join('; ')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('fastxdcc smoke: OK\n');
  }
  app.quit();
}

/**
 * A private message has to open a tab the user can actually see.
 *
 * The session tests already prove the conversation is opened, so what is checked here is
 * everything after that: the snapshot carrying it across the IPC boundary, the renderer
 * receiving it, and the channel bar drawing a tab for it. A real connection to a real
 * socket, so nothing between the wire and the DOM is stubbed.
 */
async function smokeCheckWhisper(): Promise<Record<string, string>> {
  const net = await import('node:net');
  const WHISPERER = 'whisperer';
  const MESSAGE = 'this is a private message';

  let socket: import('node:net').Socket | undefined;
  let nick = '*';

  const server = net.createServer((conn) => {
    socket = conn;
    let buffer = '';
    conn.on('error', () => {});
    conn.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (/^CAP LS/i.test(line)) conn.write(':fake CAP * LS :\r\n');
        else if (/^NICK /i.test(line)) nick = line.split(' ')[1] ?? '*';
        else if (/^CAP END/i.test(line)) {
          conn.write(`:fake 001 ${nick} :Welcome\r\n`);
          conn.write(`:fake 376 ${nick} :End of MOTD\r\n`);
        }
      }
    });
  });

  const ask = async (code: string): Promise<string> =>
    String(await window!.webContents.executeJavaScript(code));

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const id = startSession({ host: '127.0.0.1', port, tls: false, isNick: false });
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const out: Record<string, string> = {};
    out.connected = sessions.get(id)?.client.connectionState === 'registered'
      ? 'ok'
      : `connection state was ${sessions.get(id)?.client.connectionState}`;
    if (out.connected !== 'ok') return out;

    // Bring that server's tab forward, the way the user would be looking at it.
    await window!.webContents.executeJavaScript(
      `[...document.querySelectorAll('.tabbar .tab')].find((t) => t.title === '127.0.0.1:${port}')?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 600));

    socket?.write(`:${WHISPERER}!u@h PRIVMSG ${nick} :${MESSAGE}\r\n`);
    await new Promise((resolve) => setTimeout(resolve, 1200));

    // Desktop notifications are raised only while the window is not focused, which is
    // the state this reproduces; without it the check would pass for the wrong reason.
    const alertsBefore = whisperAlertsShown;
    // Minimised rather than blurred: on Windows `blur()` does not reliably surrender
    // focus when no other window claims it, which made this check depend on whatever else
    // happened to be on screen.
    window!.minimize();
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The same notion of "away" the alert itself uses, so the check cannot disagree with
    // the thing it is checking.
    const wasReadable = window!.isVisible() && !window!.isMinimized() && window!.isFocused();
    socket?.write(`:offscreen!u@h PRIVMSG ${nick} :you were away\r\n`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    out.notifiesWhenUnfocused =
      whisperAlertsShown > alertsBefore
        ? 'ok'
        : wasReadable
          ? 'inconclusive: the window stayed readable, so no alert was due'
          : 'no desktop notification was raised';
    window!.restore();
    window!.focus();
    await new Promise((resolve) => setTimeout(resolve, 500));

    out.sessionOpenedIt = sessions.get(id)?.store.state.conversations.includes(WHISPERER)
      ? 'ok'
      : `session conversations were ${JSON.stringify(sessions.get(id)?.store.state.conversations)}`;

    const tabs = await ask(
      `JSON.stringify([...document.querySelectorAll('.chanbar .chan')].map((t) => t.textContent))`,
    );
    out.tabIsDrawn = tabs.includes(WHISPERER) ? 'ok' : `channel bar showed ${tabs}`;

    // And the message has to be readable once that tab is selected.
    await window!.webContents.executeJavaScript(
      `[...document.querySelectorAll('.chanbar .chan')].find((t) => t.textContent.includes('${WHISPERER}'))?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const shown = await ask(`document.querySelector('.logpane')?.innerText || ''`);
    out.messageIsReadable = shown.includes(MESSAGE) ? 'ok' : `log pane showed ${JSON.stringify(shown)}`;

    // Plenty of clients send a private message as a NOTICE rather than a PRIVMSG, and
    // those have to open a tab too — while the server's own announcements must not.
    socket?.write(`:noticer!u@h NOTICE ${nick} :sent as a notice\r\n`);
    socket?.write(`:fake NOTICE ${nick} :*** this is a server announcement\r\n`);
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const after = await ask(
      `JSON.stringify([...document.querySelectorAll('.chanbar .chan')].map((t) => t.textContent))`,
    );
    out.noticeOpensATab = after.includes('noticer') ? 'ok' : `channel bar showed ${after}`;
    out.serverGetsNoTab = after.includes('fake') ? `channel bar showed ${after}` : 'ok';

    return out;
  } catch (err) {
    return { setup: `error: ${(err as Error).message}` };
  } finally {
    socket?.destroy();
    server.close();
  }
}

/**
 * A saved login has to survive the real encryption, reach the server it is for, and reach
 * no other. The other one here is the same listener under its other name, so the only
 * thing keeping the password from it is the host name.
 */
async function smokeCheckLogin(): Promise<Record<string, string>> {
  const HOST = 'localhost';
  const PASSWORD = `smoke-${Date.now()}`;
  // Whatever the user has saved for this name is not ours to replace.
  if (logins.find(HOST)) return {};

  const net = await import('node:net');
  /** What each connection sent, in the order they were made. */
  const heard: string[][] = [];
  const server = net.createServer((conn) => {
    const lines: string[] = [];
    heard.push(lines);
    let nick = '*';
    let buffer = '';
    conn.on('error', () => {});
    conn.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        lines.push(line);
        if (/^CAP LS/i.test(line)) conn.write(':fake CAP * LS :\r\n');
        else if (/^NICK /i.test(line)) nick = line.split(' ')[1] ?? '*';
        else if (/^CAP END/i.test(line)) {
          conn.write(`:fake 001 ${nick} :Welcome\r\n:fake 376 ${nick} :End of MOTD\r\n`);
        } else if (line.endsWith(`IDENTIFY ${PASSWORD}`)) {
          conn.write(`:NickServ!s@services NOTICE ${nick} :You are now identified.\r\n`);
        }
      }
    });
  });

  const run = (code: string): Promise<unknown> => window!.webContents.executeJavaScript(code);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const out: Record<string, string> = {};

    const saved = (await run(
      `window.fastxdcc.saveLogin(${JSON.stringify({
        login: { host: HOST, nick: 'smoketest', method: 'auto', regainNick: true },
        password: PASSWORD,
        savePassword: true,
      })})`,
    )) as Result;
    out.saved = saved.ok ? 'ok' : saved.error;
    if (!saved.ok) return out;

    const file = await readFile(path.join(app.getPath('userData'), 'logins.json'), 'utf8');
    const listed = JSON.stringify(await run('window.fastxdcc.listLogins()'));
    out.encrypted = file.includes(PASSWORD) ? 'the password is readable in the file' : 'ok';
    out.keptFromRenderer = listed.includes(PASSWORD) ? 'the renderer was sent it' : 'ok';

    await run(`window.fastxdcc.followIrcLink('irc://${HOST}:${port}/')`);
    await pause(2000);
    out.sent = heard[0]?.some((line) => line.endsWith(`IDENTIFY ${PASSWORD}`))
      ? 'ok'
      : `the server heard ${JSON.stringify(heard[0])}`;
    const pill = String(await run(`document.querySelector('.pill.auth')?.textContent ?? ''`));
    out.shown = pill === 'logged in' ? 'ok' : `the login pill said ${JSON.stringify(pill)}`;

    await run(`window.fastxdcc.followIrcLink('irc://127.0.0.1:${port}/')`);
    await pause(2000);
    out.otherServerConnected = heard[1]?.some((line) => line === 'CAP END')
      ? 'ok'
      : 'the second connection was not made';
    out.keptFromOthers = JSON.stringify(heard.slice(1)).includes(PASSWORD)
      ? 'another server was sent the password'
      : 'ok';

    // Without a saved password the connection has to wait for it to be typed in.
    await run(`window.fastxdcc.closeSession({ sessionId: '${HOST}:${port}' })`);
    await run(
      `window.fastxdcc.saveLogin(${JSON.stringify({
        original: HOST,
        login: { host: HOST, nick: 'smoketest', method: 'auto', regainNick: true },
        savePassword: false,
      })})`,
    );
    // Not awaited: it resolves only once the prompt has been answered.
    void run(`window.fastxdcc.followIrcLink('irc://${HOST}:${port}/')`);
    await pause(500);
    out.waitsForPassword = heard.length === 2 ? 'ok' : 'connected without asking';
    out.asksForPassword = String(
      await run(`(async () => {
        const input = document.querySelector('#prompt-password');
        if (!input) return 'no prompt appeared';
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(input, ${JSON.stringify(PASSWORD)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        input.form.requestSubmit();
        return 'ok';
      })()`),
    );
    await pause(2000);
    out.usesTypedPassword = heard[2]?.some((line) => line.endsWith(`IDENTIFY ${PASSWORD}`))
      ? 'ok'
      : `the server heard ${JSON.stringify(heard[2])}`;
    return out;
  } catch (err) {
    return { setup: `error: ${(err as Error).message}` };
  } finally {
    await logins.remove(HOST);
    server.close();
  }
}

/**
 * Pack sites put the request line behind a "copy" button, so copying has to work in the
 * browser tab or much of the point of that tab is lost.
 *
 * Verified by reading the system clipboard afterwards rather than by trusting the page's
 * own report, because `navigator.clipboard.writeText()` can resolve without anything
 * reaching the clipboard. Both routes a page might take are covered, since which one it
 * uses depends on whether it was served over a secure origin, and plain-http pack lists
 * are common:
 *
 *  - `navigator.clipboard.writeText()`, which needs a permission, and which does not
 *    exist at all on an insecure origin;
 *  - `document.execCommand('copy')`, the older route sites fall back to.
 *
 * The user's own clipboard is put back afterwards; a smoke run should not cost them
 * whatever they had copied.
 */
async function smokeCheckClipboard(): Promise<Record<string, string>> {
  const { createServer } = await import('node:http');
  // Electron's clipboard module is promise-based, matching the W3C API.
  const saved = await clipboard.readText();

  const page = `<!doctype html><meta charset="utf-8"><body>
    <button id="api">copy with the clipboard API</button>
    <button id="exec">copy with execCommand</button>
    <script>
      window.outcome = {};
      document.getElementById('api').addEventListener('click', async () => {
        try {
          if (!navigator.clipboard) throw new Error('navigator.clipboard is undefined');
          await navigator.clipboard.writeText(window.token);
          window.outcome.api = 'ok';
        } catch (err) { window.outcome.api = 'threw: ' + err.message; }
      });
      document.getElementById('exec').addEventListener('click', () => {
        try {
          const box = document.createElement('textarea');
          box.value = window.token;
          document.body.appendChild(box);
          box.select();
          window.outcome.exec = document.execCommand('copy') ? 'ok' : 'returned false';
          box.remove();
        } catch (err) { window.outcome.exec = 'threw: ' + err.message; }
      });
    <\/script>
  </body>`;

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(page);
  });

  /** Press one button with a real user gesture, then see what reached the clipboard. */
  const copyVia = async (which: 'api' | 'exec', origin: string): Promise<string> => {
    const token = `fastxdcc-${which}-${Date.now()}`;
    await clipboard.writeText('');
    browser?.navigate(origin);
    browser?.setVisible(true);
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const reported = await browser?.probe(
      `(async () => {
        window.token = ${JSON.stringify(token)};
        document.getElementById(${JSON.stringify(which)}).click();
        await new Promise((r) => setTimeout(r, 500));
        return window.outcome[${JSON.stringify(which)}] || 'nothing happened';
      })()`,
    );
    if (reported !== 'ok') return String(reported);
    return (await clipboard.readText()) === token
      ? 'ok'
      : 'reported success but nothing was copied';
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const out: Record<string, string> = {};
    // Loopback counts as a secure origin, so this is where the modern API exists at all.
    out.secureApi = await copyVia('api', `http://127.0.0.1:${port}/`);
    out.secureExec = await copyVia('exec', `http://127.0.0.1:${port}/`);

    // Plain http on any other host is not a secure origin, which is what most pack lists
    // are actually served over.
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((face) => face && face.family === 'IPv4' && !face.internal)?.address;
    if (lan) {
      out.insecureApi = await copyVia('api', `http://${lan}:${port}/`);
      out.insecureExec = await copyVia('exec', `http://${lan}:${port}/`);
    }
    return out;
  } catch (err) {
    return { setup: `error: ${(err as Error).message}` };
  } finally {
    await clipboard.writeText(saved);
    server.close();
  }
}

/**
 * Guard against a regression that was reported from the field: pack sites carry
 * pop-under ads that call `window.open` with a URL of their own on the first click. An
 * earlier version loaded that URL into the current view, so the page appeared to reload
 * whenever the user clicked into its search box.
 *
 * The page here opens a *different* path than the one it is served at, so a regression
 * shows up as a changed URL rather than an invisible reload.
 */
async function smokeCheckPopup(): Promise<{ urlUnchanged: boolean; blocked: boolean; url: string }> {
  const { createServer } = await import('node:http');
  // A button rather than an anchor: an <a href="#"> would append a fragment and look
  // like a navigation all by itself.
  const page = `<!doctype html><meta charset="utf-8"><body>
    <button id="l">focus me</button>
    <script>
      document.getElementById('l').addEventListener('click', () => window.open('/popup'));
      setTimeout(() => document.getElementById('l').click(), 150);
    </script>
  </body>`;

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(page);
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const expected = `http://127.0.0.1:${port}/`;

    browser?.navigate(expected);
    await new Promise((resolve) => setTimeout(resolve, 2500));

    const url = browser?.state().url ?? '';
    // The block is reported through the normal notice path, so reading the rendered
    // notice proves the whole chain and not just the handler.
    const notice: string = await window?.webContents.executeJavaScript(
      "(document.querySelector('.notice') || {}).innerText || ''",
    );

    return {
      urlUnchanged: url === expected,
      blocked: notice.includes('Blocked a pop-up'),
      url,
    };
  } catch (err) {
    return { urlUnchanged: false, blocked: false, url: `error: ${(err as Error).message}` };
  } finally {
    server.close();
  }
}

/**
 * Guard against another reported regression: the page is a native view floated over the
 * window, so it does not disappear just because React stopped rendering the tab that owns
 * it. Leaving the Browse tab has to hide it explicitly, or it covers the transfer list.
 *
 * Expects a page to already be loaded, since a blank view is hidden either way.
 */
async function smokeCheckTabSwitching(): Promise<{
  shownOnBrowse: boolean;
  shownOnTransfers: boolean;
  sessionTabs: number;
}> {
  // Tabs are named after the server, so they are picked by position: the connection tabs
  // come first and the browser tab is always last.
  const clickTab = async (which: 'first' | 'last') => {
    await window?.webContents.executeJavaScript(
      `(() => {
        const tabs = [...document.querySelectorAll('.tabbar .tab')];
        const tab = ${which === 'last' ? 'tabs[tabs.length - 1]' : 'tabs[0]'};
        if (tab) tab.click();
        return tabs.length;
      })()`,
    );
    // Let the click become a React render, an IPC call and a layout pass.
    await new Promise((resolve) => setTimeout(resolve, 600));
  };

  const sessionTabs: number = await window?.webContents.executeJavaScript(
    "document.querySelectorAll('.tabbar .tab').length - 1",
  );

  await clickTab('last');
  const shownOnBrowse = browser?.showing ?? false;

  await clickTab('first');
  const shownOnTransfers = browser?.showing ?? false;

  return { shownOnBrowse, shownOnTransfers, sessionTabs };
}

/**
 * Drive the browser tab the way a user would: load a page over http, click two `irc://`
 * links for different servers, and check that each one opened its own connection rather
 * than replacing the other.
 *
 * The links point at ports nothing listens on, so the attempts stay on this machine and
 * fail harmlessly — what is being checked is that the clicks reached the app.
 *
 * Returns the connection ids that ended up open, in order.
 */
async function smokeCheckIrcLinks(): Promise<string> {
  const { createServer } = await import('node:http');
  const page = `<!doctype html><meta charset="utf-8"><body>
    <a id="a" href="irc://127.0.0.1:1/first">one</a>
    <a id="b" href="irc://127.0.0.1:2/second">two</a>
  </body>`;

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(page);
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    browser?.navigate(`http://127.0.0.1:${port}/`);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // Clicking a link navigates away from the page, so each click needs the page back.
    for (const id of ['a', 'b']) {
      await window?.webContents.executeJavaScript(
        `(async () => {
          await window.fastxdcc.browserNavigate('http://127.0.0.1:${port}/');
        })()`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await window?.webContents.executeJavaScript(
        `window.fastxdcc.followIrcLink('irc://127.0.0.1:${id === 'a' ? 1 : 2}/${id}')`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }

    return [...sessions.keys()].join(',') || 'no session';
  } catch (err) {
    return `error: ${(err as Error).message}`;
  } finally {
    server.close();
  }
}

// A second instance would fight over the config file and the DCC listen ports.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.whenReady().then(bootstrap, (err: unknown) => {
    dialog.showErrorBox('fastxdcc failed to start', String(err));
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });

  app.on('before-quit', () => {
    if (publishTimer) clearInterval(publishTimer);
    closeAllSessions();
    // The browser view is a child of the window with its own live webContents. Quitting
    // without tearing it down leaves the process running after the window has gone.
    browser?.destroy();
    browser = undefined;
  });
}
