import { describe, expect, it } from 'vitest';
import { describeLastLogin } from '../src/renderer/loginText.js';

describe('describeLastLogin', () => {
  const now = new Date(2026, 11, 31, 18, 0);

  it('gives the time for today and the date for earlier', () => {
    const today = new Date(2026, 11, 31, 12, 41).getTime();
    const earlier = new Date(2026, 11, 30, 12, 41).getTime();
    expect(describeLastLogin({ at: today, ok: true }, now, 'en-GB').text).toBe('OK, today 12:41');
    expect(describeLastLogin({ at: earlier, ok: true }, now, 'en-GB').text).toBe('OK, 30/12/2026');
  });

  it('says why it failed', () => {
    expect(describeLastLogin({ at: 0, ok: false, reason: 'wrong password' }, now)).toEqual({
      text: 'wrong password',
      tone: 'bad',
    });
    expect(describeLastLogin(undefined, now).text).toBe('never used');
  });
});
