import React, { useState } from 'react';
import type { PasswordRequest } from '../../electron/ipc.js';

interface Props {
  request: PasswordRequest;
  /** Null to connect without logging in. */
  onAnswer: (password: string | null) => void;
}

/** Asks for the password of a login that has none saved, while its connection waits. */
export function PasswordPrompt({ request, onAnswer }: Props): React.ReactElement {
  const [password, setPassword] = useState('');
  return (
    <div className="backdrop over">
      <form
        className="dialog small"
        onSubmit={(event) => {
          event.preventDefault();
          if (password) onAnswer(password);
        }}
      >
        <header>
          <span>Log in to {request.host}</span>
        </header>
        <div className="body">
          {request.unreadable ? (
            <p className="intro">
              The saved password cannot be read on this computer. Save the login again to replace
              it.
            </p>
          ) : null}
          <div className="grid">
            <label htmlFor="prompt-password">Password for {request.nick}</label>
            <input
              id="prompt-password"
              type="password"
              autoComplete="off"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        <footer>
          <span className="spacer" />
          <button type="button" onClick={() => onAnswer(null)}>
            Connect without login
          </button>
          <button type="submit" className="primary" disabled={!password}>
            Log in
          </button>
        </footer>
      </form>
    </div>
  );
}
