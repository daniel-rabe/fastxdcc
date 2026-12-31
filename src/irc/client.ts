/**
 * The protocol half of an IRC connection: registration (with SASL), keepalive, channel
 * membership, CTCP dispatch, and reconnection.
 */

import { EventEmitter } from 'node:events';
import { Connection, type ConnectionOptions } from './connection.js';
import { extractCtcp, formatCtcp, stripCtcp } from './ctcp.js';
import { classifyServiceReply, serviceNick } from './services.js';
import { formatMessage, parseIsupport, parseMessage, type Message } from './parser.js';

export interface ChannelConfig {
  name: string;
  key?: string;
}

export interface Credentials {
  /** SASL PLAIN credentials. Preferred over NickServ when the server supports it. */
  sasl?: { account: string; password: string };
  /** Fallback when SASL is unavailable or not configured. */
  nickserv?: { password: string; account?: string; service?: string };
}

/**
 * Where logging in to the user's account stands. `unconfirmed` means NickServ was told the
 * password but never gave an answer we recognise.
 */
export type AuthState = 'none' | 'pending' | 'ok' | 'failed' | 'unconfirmed';

export interface AuthEvent {
  state: AuthState;
  /** Why it failed, in words for the user. */
  reason?: string;
}

export interface ClientOptions extends ConnectionOptions, Credentials {
  nick: string;
  username?: string;
  realname?: string;
  /** Take the nick back once logged in, when somebody (or our own ghost) holds it. */
  regainNick?: boolean;
  /** How long NickServ gets to answer before channels are joined without it. */
  loginTimeoutMs?: number;
  channels?: ChannelConfig[];
  /** Attempts before giving up; 0 disables reconnection. */
  maxReconnectAttempts?: number;
}

export interface CtcpEvent {
  from: string;
  target: string;
  command: string;
  args: string;
  /** CTCP replies arrive as NOTICE; requests arrive as PRIVMSG. */
  isReply: boolean;
}

export interface TopicEvent {
  channel: string;
  /** The topic text, or empty when the channel has none. */
  topic: string;
  /** Who set it, present only when the change arrived live rather than on joining. */
  by?: string;
}

export interface TextEvent {
  from: string;
  target: string;
  text: string;
  /**
   * True unless the sender is demonstrably a person.
   *
   * A real client's message carries a full `nick!user@host` prefix. The server's own
   * announcements carry a bare name, and whether that name looks like a host is only a
   * guess — so anything without a user or host part is treated as not a person, which is
   * the safe way round for deciding whether to open a conversation for it.
   */
  fromServer: boolean;
}

export type ClientState = 'disconnected' | 'connecting' | 'registering' | 'registered';

export interface ClientEvents {
  state: [ClientState];
  registered: [string];
  /** Our own nick changed after registration. */
  nick: [string];
  auth: [AuthEvent];
  /** NickServ says our nick belongs to an account, and we have no login to answer with. */
  loginWanted: [];
  /** Login is settled one way or the other, and the configured channels are being joined. */
  ready: [];
  message: [Message];
  privmsg: [TextEvent];
  notice: [TextEvent];
  ctcp: [CtcpEvent];
  joined: [string];
  /** The server has finished describing a channel we joined; its topic, if any, is known. */
  joinCompleted: [string];
  /** The server refused to let us into this channel. */
  joinFailed: [string];
  /** We are no longer in this channel, whether we left or were removed. */
  parted: [string];
  /** A channel's topic, on joining it and whenever it changes afterwards. */
  topic: [TopicEvent];
  /** Human-readable line for the UI log. */
  status: [string];
  error: [Error];
  closed: [];
}

export declare interface IrcClient {
  on<K extends keyof ClientEvents>(event: K, listener: (...args: ClientEvents[K]) => void): this;
  once<K extends keyof ClientEvents>(event: K, listener: (...args: ClientEvents[K]) => void): this;
  off<K extends keyof ClientEvents>(event: K, listener: (...args: ClientEvents[K]) => void): this;
  emit<K extends keyof ClientEvents>(event: K, ...args: ClientEvents[K]): boolean;
}

const LOGIN_TIMEOUT_MS = 10_000;
/** SASL holds registration open, so a server that goes quiet must not hang the connection. */
const SASL_TIMEOUT_MS = 15_000;

/**
 * Ways to get a nick back, in the order tried. Networks know different ones, and GHOST
 * comes before RECOVER because the latter leaves the nick held on older services, which
 * RELEASE then undoes.
 */
const REGAIN_COMMANDS = ['REGAIN', 'GHOST', 'RECOVER', 'RELEASE'];
/** How long a service gets to act on one of them before we ask for the nick ourselves. */
const REGAIN_WAIT_MS = 2_000;
/** After the service has answered, for a nick change it makes itself to arrive first. */
const REGAIN_SETTLE_MS = 200;

export class IrcClient extends EventEmitter {
  private connection?: Connection;
  private state: ClientState = 'disconnected';
  private currentNick: string;
  private nickAttempt = 0;
  private reconnectAttempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private stopping = false;

  private saslInProgress = false;
  private saslTimer?: NodeJS.Timeout;
  private credentials: Credentials;
  /** The server refused these credentials; trying them again could lock the account. */
  private rejected = false;
  private auth: AuthState = 'none';
  /** NickServ has been sent a password on this connection. */
  private identifySent = false;
  private identifyTimer?: NodeJS.Timeout;
  private motdDone = false;
  private joinsSent = false;
  private regainTried = false;
  /** Index into REGAIN_COMMANDS while the nick is being taken back. */
  private regainStep?: number;
  private regainAnswered = false;
  private regainTimer?: NodeJS.Timeout;
  /** Channels that refused us for not being logged in, lower-cased. */
  private readonly needLogin = new Set<string>();
  /** Keys channels were joined with, so a refused join can be repeated. */
  private readonly joinKeys = new Map<string, string>();
  private capLsBuffer = '';

  readonly isupport: Record<string, string | true> = {};
  readonly channels = new Set<string>();
  /** Current topic per joined channel, keyed by lower-cased name. */
  readonly topics = new Map<string, string>();

  constructor(private readonly options: ClientOptions) {
    super();
    this.currentNick = options.nick;
    this.credentials = { sasl: options.sasl, nickserv: options.nickserv };
  }

  get nick(): string {
    return this.currentNick;
  }

  /** The server this client was built for, so callers can compare it against a link. */
  get host(): string {
    return this.options.host;
  }

  get port(): number {
    return this.options.port;
  }

  get tls(): boolean {
    return this.options.tls;
  }

  get authState(): AuthState {
    return this.auth;
  }

  get connectionState(): ClientState {
    return this.state;
  }

  /** The local address of the IRC socket - a usable default for reverse-DCC listeners. */
  get localAddress(): string | undefined {
    return this.connection?.localAddress;
  }

  private setState(state: ClientState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  connect(): void {
    this.stopping = false;
    this.openConnection();
  }

  private openConnection(): void {
    this.setState('connecting');
    this.saslInProgress = false;
    this.clearLoginTimers();
    this.identifySent = false;
    this.motdDone = false;
    this.joinsSent = false;
    this.regainTried = false;
    this.regainStep = undefined;
    this.needLogin.clear();
    // A refusal outlives the connection: the same password is not offered again.
    if (!this.rejected) this.setAuth('none');
    this.capLsBuffer = '';
    this.nickAttempt = 0;
    this.currentNick = this.options.nick;
    this.channels.clear();
    this.topics.clear();

    const conn = new Connection(this.options);
    this.connection = conn;

    conn.on('connect', () => {
      this.emit('status', `Connected to ${this.options.host}:${this.options.port}`);
      this.reconnectAttempt = 0;
      this.register();
    });
    conn.on('line', (line) => this.onLine(line));
    conn.on('error', (err) => this.emit('error', err));
    conn.on('close', () => {
      this.clearLoginTimers();
      this.regainStep = undefined;
      if (this.auth !== 'failed') this.setAuth('none');
      this.setState('disconnected');
      this.emit('closed');
      this.scheduleReconnect();
    });

    conn.connect();
  }

  private scheduleReconnect(): void {
    const max = this.options.maxReconnectAttempts ?? 10;
    if (this.stopping || max === 0) return;
    if (this.reconnectAttempt >= max) {
      this.emit('error', new Error(`Giving up after ${max} reconnection attempts`));
      return;
    }
    const delay = Math.min(60_000, 2_000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt++;
    this.emit(
      'status',
      `Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempt})`,
    );
    this.reconnectTimer = setTimeout(() => this.openConnection(), delay);
    this.reconnectTimer.unref?.();
  }

  private register(): void {
    this.setState('registering');
    // CAP LS must come before NICK/USER so the server holds registration open for SASL.
    this.send('CAP', ['LS', '302']);
    this.send('NICK', [this.currentNick]);
    this.send('USER', [
      this.options.username ?? this.options.nick,
      '0',
      '*',
      this.options.realname ?? 'fastxdcc',
    ]);
  }

  private onLine(line: string): void {
    const msg = parseMessage(line);
    if (!msg) return;
    this.emit('message', msg);

    switch (msg.command) {
      case 'PING':
        // Never queued: a delayed PONG gets us pinged out during a busy transfer.
        this.connection?.sendImmediate(formatMessage('PONG', msg.params.slice(0, 1)));
        return;
      case 'CAP':
        this.onCap(msg);
        return;
      case 'AUTHENTICATE':
        this.onAuthenticate(msg);
        return;
      case 'PRIVMSG':
      case 'NOTICE':
        this.onText(msg);
        return;
      case 'JOIN':
        if (msg.prefix?.nick === this.currentNick) {
          const channel = msg.params[0] ?? '';
          this.channels.add(channel.toLowerCase());
          this.emit('joined', channel);
          this.emit('status', `Joined ${channel}`);
        }
        return;
      case 'TOPIC':
        // Anyone in the channel may change it, so this is not limited to our own nick.
        this.setTopic(msg.params[0] ?? '', msg.params[1] ?? '', msg.prefix?.nick);
        return;
      case 'PART':
        // Only our own departure changes what we are in; other people's are chatter.
        if (msg.prefix?.nick === this.currentNick) this.dropChannel(msg.params[0] ?? '');
        return;
      case 'KICK':
        if (msg.params[1] === this.currentNick) {
          const channel = msg.params[0] ?? '';
          this.emit('status', `Kicked from ${channel}${msg.params[2] ? `: ${msg.params[2]}` : ''}`);
          this.dropChannel(channel);
        }
        return;
      case 'ERROR':
        this.emit('error', new Error(msg.params.join(' ')));
        return;
      case 'NICK':
        if (msg.prefix?.nick === this.currentNick && msg.params[0]) {
          this.currentNick = msg.params[0];
          this.emit('nick', this.currentNick);
          if (this.regainStep !== undefined && this.currentNick === this.options.nick) {
            this.finishRegain(true);
          }
        }
        return;
      case 'MODE':
        // Several networks mark a logged-in user with +r, whatever their NickServ says.
        if (
          this.identifySent &&
          msg.params[0] === this.currentNick &&
          /\+[^-]*r/.test(msg.params[1] ?? '')
        ) {
          this.loginConfirmed();
        }
        return;
      default:
        break;
    }

    this.onNumeric(msg);
  }

  private onNumeric(msg: Message): void {
    switch (msg.command) {
      case '001': // RPL_WELCOME
        if (msg.params[0]) this.currentNick = msg.params[0];
        this.setState('registered');
        this.emit('registered', this.currentNick);
        this.emit('status', `Registered as ${this.currentNick}`);
        this.loginAfterRegistration();
        break;
      case '005': // RPL_ISUPPORT
        Object.assign(this.isupport, parseIsupport(msg.params));
        break;
      case '376': // RPL_ENDOFMOTD
      case '422': // ERR_NOMOTD
        this.motdDone = true;
        this.proceed();
        break;
      case '433': {
        // ERR_NICKNAMEINUSE
        if (this.state === 'registered') {
          // We keep the nick we have; only the request for another one failed.
          if (this.regainStep !== undefined) this.regain(this.regainStep + 1);
          else this.emit('status', `Nick ${msg.params[1] ?? ''} is in use`);
          break;
        }
        this.nickAttempt++;
        if (this.nickAttempt > 5) {
          this.emit('error', new Error('Could not find an available nickname'));
          break;
        }
        this.currentNick = `${this.options.nick}${'_'.repeat(this.nickAttempt)}`;
        this.emit('status', `Nick in use; trying ${this.currentNick}`);
        this.send('NICK', [this.currentNick]);
        break;
      }
      case '437': // ERR_UNAVAILRESOURCE, for a nick that services are holding
        if (this.regainStep !== undefined) this.regain(this.regainStep + 1);
        break;
      case '900': // RPL_LOGGEDIN, by SASL or by NickServ
        this.loginConfirmed(msg.params[2]);
        break;
      case '901': // RPL_LOGGEDOUT
        this.setAuth('none');
        break;
      case '903': // RPL_SASLSUCCESS
        this.loginConfirmed();
        this.endSasl();
        break;
      case '902': // ERR_NICKLOCKED
      case '904': // ERR_SASLFAIL
        if (this.saslInProgress) {
          const { sasl, nickserv } = this.credentials;
          // The same password would only be refused a second time.
          if (!nickserv || nickserv.password === sasl?.password) {
            this.loginRejected(
              msg.command === '902' ? 'the account is locked' : 'wrong account name or password',
            );
          } else {
            this.emit('status', 'SASL login failed; trying NickServ');
          }
        }
        this.endSasl();
        break;
      case '905': // ERR_SASLTOOLONG
      case '906': // ERR_SASLABORTED
      case '907': // ERR_SASLALREADY
        if (this.saslInProgress) this.emit('status', `SASL is not usable here (${msg.command})`);
        this.endSasl();
        break;
      case '401': // ERR_NOSUCHNICK
      case '440': // ERR_SERVICESDOWN
        if (
          this.auth === 'pending' &&
          this.identifySent &&
          serviceNick(msg.params[1] ?? '') === serviceNick(this.service)
        ) {
          this.loginFailed(`${this.service} is not available on this server`);
        }
        break;
      case '332': // RPL_TOPIC, sent on joining a channel that has one
        this.setTopic(msg.params[1] ?? '', msg.params[2] ?? '');
        break;
      case '331': // RPL_NOTOPIC
        this.setTopic(msg.params[1] ?? '', '');
        break;
      case '366': // RPL_ENDOFNAMES, the last thing sent on joining, after any topic
        this.emit('joinCompleted', msg.params[1] ?? '');
        break;
      case '403': // ERR_NOSUCHCHANNEL
      case '405': // ERR_TOOMANYCHANNELS
      case '470': // ERR_LINKCHANNEL, sent when forwarded to another channel instead
      case '471': // ERR_CHANNELISFULL
      case '473': // ERR_INVITEONLYCHAN
      case '474': // ERR_BANNEDFROMCHAN
      case '475': // ERR_BADCHANNELKEY
      case '476': // ERR_BADCHANMASK
      case '477': // ERR_NEEDREGGEDNICK
      case '489': // ERR_SECUREONLYCHAN
      case '520': // ERR_OPERONLY
        this.emit(
          'status',
          `Cannot join ${msg.params[1] ?? '?'}: ${msg.params.at(-1) ?? msg.command}`,
        );
        if (msg.command === '477' && msg.params[1]) {
          this.needLogin.add(msg.params[1].toLowerCase());
        }
        this.emit('joinFailed', msg.params[1] ?? '');
        break;
      default:
        break;
    }
  }

  private onCap(msg: Message): void {
    const sub = (msg.params[1] ?? '').toUpperCase();

    if (sub === 'LS') {
      // CAP LS 302 may be split across lines, marked by a `*` before the list.
      const isMultiline = msg.params[2] === '*';
      this.capLsBuffer += ` ${msg.params[isMultiline ? 3 : 2] ?? ''}`;
      if (isMultiline) return;

      const caps = new Map(
        this.capLsBuffer
          .trim()
          .split(/\s+/)
          .filter((c) => c !== '')
          .map((c) => {
            const [name = '', value = ''] = c.split('=', 2);
            return [name.toLowerCase(), value.toUpperCase()] as const;
          }),
      );
      // The mechanism list is optional; without one, PLAIN is worth trying.
      const mechanisms = caps.get('sasl');
      const offersPlain =
        mechanisms !== undefined && (mechanisms === '' || mechanisms.split(',').includes('PLAIN'));

      if (this.credentials.sasl && !this.rejected && offersPlain) {
        this.setAuth('pending');
        this.saslTimer = setTimeout(() => {
          this.emit('status', 'No answer to the SASL login');
          this.endSasl();
        }, SASL_TIMEOUT_MS);
        this.saslTimer.unref?.();
        this.send('CAP', ['REQ', 'sasl']);
      } else {
        this.send('CAP', ['END']);
      }
      return;
    }

    if (sub === 'ACK' && (msg.params[2] ?? '').toLowerCase().includes('sasl')) {
      this.saslInProgress = true;
      this.emit('status', `Logging in as ${this.credentials.sasl?.account ?? ''} (SASL)`);
      this.send('AUTHENTICATE', ['PLAIN']);
      return;
    }

    if (sub === 'NAK') {
      this.emit('status', 'Server refused the SASL capability');
      this.endSasl();
    }
  }

  /** Let registration go on, whatever became of SASL. */
  private endSasl(): void {
    clearTimeout(this.saslTimer);
    this.saslInProgress = false;
    if (this.state === 'registering') this.send('CAP', ['END']);
  }

  private onAuthenticate(msg: Message): void {
    if (!this.saslInProgress || !this.credentials.sasl) return;
    if (msg.params[0] !== '+') return;

    const { account, password } = this.credentials.sasl;
    const payload = Buffer.from(`${account}\0${account}\0${password}`, 'utf8').toString('base64');

    // AUTHENTICATE payloads go in 400-character chunks; a final chunk that is exactly
    // 400 characters must be followed by a lone `+` so the server knows it ended.
    for (let i = 0; i < payload.length; i += 400) {
      this.send('AUTHENTICATE', [payload.slice(i, i + 400)]);
    }
    if (payload.length % 400 === 0) this.send('AUTHENTICATE', ['+']);
  }

  private get service(): string {
    return this.credentials.nickserv?.service || 'NickServ';
  }

  private setAuth(state: AuthState, reason?: string): void {
    if (this.auth === state) return;
    this.auth = state;
    this.emit('auth', { state, ...(reason ? { reason } : {}) });
  }

  private clearLoginTimers(): void {
    clearTimeout(this.saslTimer);
    clearTimeout(this.identifyTimer);
    clearTimeout(this.regainTimer);
  }

  /** Registration is done: whatever SASL did not settle is up to NickServ. */
  private loginAfterRegistration(): void {
    if (this.auth === 'ok' || this.rejected) return;
    if (this.credentials.nickserv) this.identify();
    else if (this.credentials.sasl) this.loginFailed('SASL is not usable on this server');
  }

  private identify(): void {
    const ns = this.credentials.nickserv;
    if (!ns) return;
    // Without a name NickServ takes the password to be for the nick we are using, which is
    // the wrong one when ours was taken.
    const account =
      ns.account || (this.currentNick === this.options.nick ? undefined : this.options.nick);
    this.identifySent = true;
    this.setAuth('pending');
    this.emit('status', `Logging in as ${account ?? this.currentNick} (${this.service})`);
    this.send('PRIVMSG', [
      this.service,
      account ? `IDENTIFY ${account} ${ns.password}` : `IDENTIFY ${ns.password}`,
    ]);
    clearTimeout(this.identifyTimer);
    this.identifyTimer = setTimeout(() => {
      this.emit('status', `${this.service} did not confirm the login; carrying on`);
      this.setAuth('unconfirmed');
      this.proceed();
    }, this.options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS);
    this.identifyTimer.unref?.();
  }

  private loginConfirmed(account?: string): void {
    if (this.auth === 'ok') return;
    clearTimeout(this.identifyTimer);
    this.rejected = false;
    this.setAuth('ok');
    this.emit('status', account ? `Logged in as ${account}` : 'Logged in');
    this.proceed();
  }

  private loginRejected(reason: string): void {
    this.rejected = true;
    this.loginFailed(reason);
  }

  private loginFailed(reason: string): void {
    clearTimeout(this.identifyTimer);
    this.setAuth('failed', reason);
    this.emit('status', `Login failed: ${reason}`);
    this.proceed();
  }

  /**
   * Log in with other credentials on a connection that is already up, or remember them for
   * the next one. SASL belongs to registration, so only NickServ can be used here.
   */
  login(credentials: Credentials): void {
    this.credentials = credentials;
    this.rejected = false;
    this.regainTried = false;
    if (this.state === 'registered') this.identify();
  }

  /**
   * The next step once login is settled: get the nick back, then join. Channels wait for
   * both, because some only let in people who are logged in.
   */
  private proceed(): void {
    if (this.state !== 'registered' || !this.motdDone) return;
    if (this.auth === 'pending' || this.regainStep !== undefined) return;

    if (
      this.auth === 'ok' &&
      !this.regainTried &&
      (this.options.regainNick ?? true) &&
      this.currentNick !== this.options.nick &&
      (this.credentials.nickserv || this.credentials.sasl)
    ) {
      this.regainTried = true;
      this.emit('status', `Taking back the nick ${this.options.nick}`);
      this.regain(0);
      return;
    }

    if (!this.joinsSent) {
      this.joinsSent = true;
      this.joinConfiguredChannels();
      this.emit('ready');
    } else if (this.auth === 'ok') {
      const refused = [...this.needLogin];
      this.needLogin.clear();
      for (const channel of refused) this.join(channel, this.joinKeys.get(channel));
    }
  }

  private regain(step: number): void {
    const command = REGAIN_COMMANDS[step];
    if (!command) {
      this.finishRegain(false);
      return;
    }
    this.regainStep = step;
    this.regainAnswered = false;
    const password = this.credentials.nickserv?.password ?? this.credentials.sasl?.password ?? '';
    this.send('PRIVMSG', [this.service, `${command} ${this.options.nick} ${password}`]);
    this.claimNickIn(REGAIN_WAIT_MS);
  }

  /** Ask for the nick ourselves, unless the service has changed it for us by then. */
  private claimNickIn(ms: number): void {
    clearTimeout(this.regainTimer);
    this.regainTimer = setTimeout(() => {
      const step = this.regainStep;
      if (step === undefined) return;
      this.send('NICK', [this.options.nick]);
      this.regainTimer = setTimeout(() => this.regain(step + 1), REGAIN_WAIT_MS);
      this.regainTimer.unref?.();
    }, ms);
    this.regainTimer.unref?.();
  }

  private finishRegain(succeeded: boolean): void {
    clearTimeout(this.regainTimer);
    this.regainStep = undefined;
    this.emit(
      'status',
      succeeded
        ? `Now known as ${this.currentNick}`
        : `Could not take back ${this.options.nick}; staying ${this.currentNick}`,
    );
    this.proceed();
  }

  /** Follow what NickServ tells us. The notice itself is still shown like any other. */
  private onServiceNotice(text: string): void {
    if (this.regainStep !== undefined) {
      // One answer per command: further lines must not restart the wait for the nick.
      if (!this.regainAnswered) {
        this.regainAnswered = true;
        this.claimNickIn(REGAIN_SETTLE_MS);
      }
      return;
    }
    switch (classifyServiceReply(text)) {
      case 'loggedIn':
        this.loginConfirmed();
        return;
      case 'rejected':
        if (this.identifySent && (this.auth === 'pending' || this.auth === 'unconfirmed')) {
          this.loginRejected('wrong account name or password');
        }
        return;
      case 'registered':
        if (!this.credentials.nickserv && !this.credentials.sasl && this.auth !== 'ok') {
          this.emit('loginWanted');
        }
        return;
      default:
        return;
    }
  }

  private joinConfiguredChannels(): void {
    for (const channel of this.options.channels ?? []) {
      this.join(channel.name, channel.key);
    }
  }

  private onText(msg: Message): void {
    const from = msg.prefix?.nick ?? '';
    const target = msg.params[0] ?? '';
    const body = msg.params[1] ?? '';
    const isReply = msg.command === 'NOTICE';

    for (const ctcp of extractCtcp(body)) {
      this.emit('ctcp', { from, target, command: ctcp.command, args: ctcp.args, isReply });
    }

    const text = stripCtcp(body);
    if (text === '') return;
    if (isReply && from.toLowerCase() === serviceNick(this.service)) this.onServiceNotice(text);
    this.emit(isReply ? 'notice' : 'privmsg', {
      from,
      target,
      text,
      fromServer:
        !msg.prefix ||
        msg.prefix.isServer ||
        (msg.prefix.user === undefined && msg.prefix.host === undefined),
    });
  }

  send(command: string, params: string[] = []): void {
    this.connection?.send(formatMessage(command, params));
  }

  raw(line: string): void {
    this.connection?.send(line);
  }

  join(channel: string, key?: string): void {
    if (key) this.joinKeys.set(channel.toLowerCase(), key);
    this.send('JOIN', key ? [channel, key] : [channel]);
  }

  part(channel: string, reason = ''): void {
    this.send('PART', reason ? [channel, reason] : [channel]);
    // Dropped straight away rather than on the server's echo, so the UI reacts even when
    // the connection is already gone. `dropChannel` ignores the echo when it arrives.
    this.dropChannel(channel);
  }

  /** Forget a channel, announcing it only the first time. */
  private dropChannel(channel: string): void {
    if (!this.channels.delete(channel.toLowerCase())) return;
    this.topics.delete(channel.toLowerCase());
    this.emit('parted', channel);
  }

  /**
   * Record a channel's topic. An empty one is stored as absent rather than as a blank
   * string, so "this channel has no topic" and "we have not been told yet" read alike to
   * everything downstream — both mean there is nothing to show.
   */
  private setTopic(channel: string, topic: string, by?: string): void {
    if (channel === '') return;
    const key = channel.toLowerCase();
    if (topic === '') this.topics.delete(key);
    else this.topics.set(key, topic);
    this.emit('topic', { channel, topic, ...(by ? { by } : {}) });
  }

  /** The topic of a joined channel, matched case-insensitively. */
  topicFor(channel: string): string | undefined {
    return this.topics.get(channel.toLowerCase());
  }

  say(target: string, text: string): void {
    this.send('PRIVMSG', [target, text]);
  }

  ctcp(target: string, command: string, args = ''): void {
    this.send('PRIVMSG', [target, formatCtcp(command, args)]);
  }

  /** True once we are in the channel, matched case-insensitively. */
  isIn(channel: string): boolean {
    return this.channels.has(channel.toLowerCase());
  }

  quit(reason = 'fastxdcc'): void {
    this.stopping = true;
    this.clearLoginTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.connection?.connected) {
      this.connection.sendImmediate(formatMessage('QUIT', [reason]));
    }
    this.connection?.close();
    this.setState('disconnected');
  }
}
