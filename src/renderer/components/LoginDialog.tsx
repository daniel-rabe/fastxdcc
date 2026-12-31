import React, { useState } from 'react';
import type { LoginFields, LoginView } from '../../app/logins.js';
import { api, unwrap } from '../api.js';

interface Props {
  /** The saved login being edited; absent for a new one. */
  saved?: LoginView;
  /** What a new login starts out with. */
  preset?: { host: string; nick: string };
  onSaved: () => void;
  onClose: () => void;
}

export function LoginDialog({ saved, preset, onSaved, onClose }: Props): React.ReactElement {
  const [login, setLogin] = useState<LoginFields>(() => ({
    host: saved?.host ?? preset?.host ?? '',
    nick: saved?.nick ?? preset?.nick ?? '',
    method: saved?.method ?? 'auto',
    account: saved?.account ?? '',
    service: saved?.service ?? '',
    regainNick: saved?.regainNick ?? true,
  }));
  const [password, setPassword] = useState('');
  const [savePassword, setSavePassword] = useState(saved?.hasPassword ?? true);
  const [busy, setBusy] = useState<'test' | 'save'>();
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string }>();

  const patch = (change: Partial<LoginFields>) => {
    setOutcome(undefined);
    setLogin((current) => ({ ...current, ...change }));
  };

  const request = {
    ...(saved ? { original: saved.host } : {}),
    login,
    ...(password ? { password } : {}),
  };

  async function run(what: 'test' | 'save', action: () => Promise<void>): Promise<void> {
    setBusy(what);
    setOutcome(undefined);
    try {
      await action();
    } catch (err) {
      setOutcome({ ok: false, message: (err as Error).message });
    } finally {
      setBusy(undefined);
    }
  }

  const test = () =>
    run('test', async () => setOutcome(await unwrap(api.testLogin(request))));
  const save = () =>
    run('save', async () => {
      await unwrap(api.saveLogin({ ...request, savePassword }));
      onSaved();
    });

  return (
    <div className="backdrop over">
      <form
        className="dialog small"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <header>
          <span>{saved ? `Login for ${saved.host}` : 'New login'}</span>
        </header>

        <div className="body">
          <div className="grid">
            <label htmlFor="login-host">Server</label>
            <input
              id="login-host"
              value={login.host}
              placeholder="irc.example.net"
              autoFocus={!login.host}
              onChange={(e) => patch({ host: e.target.value })}
            />

            <label htmlFor="login-nick">Nickname</label>
            <input
              id="login-nick"
              value={login.nick}
              onChange={(e) => patch({ nick: e.target.value })}
            />
            <div className="hint">Used on this server instead of the general nickname.</div>

            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              autoComplete="off"
              autoFocus={Boolean(login.host)}
              value={password}
              placeholder={saved?.hasPassword ? 'saved, type to replace' : ''}
              onChange={(e) => {
                setOutcome(undefined);
                setPassword(e.target.value);
              }}
            />
            <div className="hint">
              Encrypted by the operating system for your user account. It cannot be shown again,
              only replaced.
            </div>

            <span />
            <label className="checkline">
              <input
                type="checkbox"
                checked={savePassword}
                onChange={(e) => setSavePassword(e.target.checked)}
              />
              Save password
            </label>

            <span />
            <label className="checkline">
              <input
                type="checkbox"
                checked={login.regainNick}
                onChange={(e) => patch({ regainNick: e.target.checked })}
              />
              Take the nickname back if it is in use
            </label>

            <label htmlFor="login-method">Method</label>
            <select
              id="login-method"
              value={login.method}
              onChange={(e) => patch({ method: e.target.value as LoginFields['method'] })}
            >
              <option value="auto">Automatic (SASL, otherwise NickServ)</option>
              <option value="sasl">SASL only</option>
              <option value="nickserv">NickServ only</option>
            </select>

            <label htmlFor="login-account">Account name</label>
            <input
              id="login-account"
              value={login.account ?? ''}
              placeholder="same as nickname"
              onChange={(e) => patch({ account: e.target.value })}
            />

            {login.method !== 'sasl' ? (
              <>
                <label htmlFor="login-service">Service</label>
                <input
                  id="login-service"
                  value={login.service ?? ''}
                  placeholder="NickServ"
                  onChange={(e) => patch({ service: e.target.value })}
                />
                <div className="hint">
                  Some networks need a full address, such as NickServ@services.example.net.
                </div>
              </>
            ) : null}
          </div>
        </div>

        <footer>
          <button type="button" onClick={() => void test()} disabled={busy !== undefined}>
            {busy === 'test' ? 'Testing…' : 'Test login'}
          </button>
          <span className={`outcome ${outcome ? (outcome.ok ? 'ok' : 'bad') : ''}`}>
            {outcome?.message}
          </span>
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy !== undefined}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </footer>
      </form>
    </div>
  );
}
