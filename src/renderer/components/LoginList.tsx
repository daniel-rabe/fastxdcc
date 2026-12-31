import React from 'react';
import type { LoginView } from '../../app/logins.js';
import { api, unwrap } from '../api.js';
import { describeLastLogin } from '../loginText.js';

interface Props {
  logins: LoginView[];
  /** Open the dialog for a saved login, or for a new one. */
  onEdit: (login?: LoginView) => void;
  onChanged: () => void;
  onError: (text: string) => void;
}

/** The saved logins in the settings. Changes here take effect at once. */
export function LoginList({ logins, onEdit, onChanged, onError }: Props): React.ReactElement {
  const remove = async (host: string) => {
    try {
      const { removed } = await unwrap(api.removeLogin({ host }));
      if (removed) onChanged();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  return (
    <fieldset>
      <legend>Logins</legend>
      {logins.length > 0 ? (
        <table className="login-list">
          <thead>
            <tr>
              <th>Server</th>
              <th>Nickname</th>
              <th>Password</th>
              <th>Last login</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {logins.map((login) => {
              const last = describeLastLogin(login.lastLogin);
              return (
                <tr key={login.host}>
                  <td className="host">{login.host}</td>
                  <td>{login.nick}</td>
                  <td>{login.hasPassword ? 'saved, encrypted' : 'ask when connecting'}</td>
                  <td className={last.tone}>{last.text}</td>
                  <td className="actions">
                    <button className="link" onClick={() => onEdit(login)}>
                      Edit
                    </button>
                    <button className="link" onClick={() => void remove(login.host)}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      <div className="login-add">
        <button onClick={() => onEdit()}>Add login…</button>
        <span>
          For a nickname registered with NickServ. Each login is used only on its own server.
        </span>
      </div>
    </fieldset>
  );
}
