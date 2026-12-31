/** Wording for logins, kept apart from the components so it can be tested. */

import type { LoginView } from '../app/logins.js';

export interface Described {
  text: string;
  tone: '' | 'ok' | 'bad';
}

/** The outcome of a login's last use, e.g. "OK, today 12:41". */
export function describeLastLogin(
  last: LoginView['lastLogin'],
  now: Date = new Date(),
  locale?: string,
): Described {
  if (!last) return { text: 'never used', tone: '' };
  if (!last.ok) return { text: last.reason ?? 'failed', tone: 'bad' };
  const at = new Date(last.at);
  const time = at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const day =
    at.toDateString() === now.toDateString() ? `today ${time}` : at.toLocaleDateString(locale);
  return { text: `OK, ${day}`, tone: 'ok' };
}
