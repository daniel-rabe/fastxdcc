import { describe, expect, it } from 'vitest';
import { classifyServiceReply, redactServiceMessage, serviceNick } from '../src/irc/services.js';

describe('classifyServiceReply', () => {
  it.each([
    'Password accepted - you are now recognized.',
    'You are now identified for \x02me\x02.',
    'You are now logged in as me.',
    'You are already logged in as me.',
    'You are successfully identified as me.',
  ])('recognises success: %s', (text) => {
    expect(classifyServiceReply(text)).toBe('loggedIn');
  });

  it.each([
    'Password incorrect.',
    'Invalid password for \x02me\x02.',
    'Your nick isn\'t registered.',
    '\x02me\x02 is not a registered nickname.',
    'Nick \x02me\x02 is not registered.',
  ])('recognises refusal: %s', (text) => {
    expect(classifyServiceReply(text)).toBe('rejected');
  });

  it.each([
    'This nickname is registered. Please choose a different nickname, or identify via \x02/msg NickServ IDENTIFY password\x02.',
    'This nickname is registered and protected.  If it is your nick, type /msg NickServ IDENTIFY password.',
  ])('recognises a nick that belongs to somebody: %s', (text) => {
    expect(classifyServiceReply(text)).toBe('registered');
  });

  it.each(['You are not logged in.', 'Welcome to the network!', 'Last login from: host'])(
    'makes nothing of %s',
    (text) => {
      expect(classifyServiceReply(text)).toBeUndefined();
    },
  );
});

describe('redactServiceMessage', () => {
  it.each([
    ['NickServ', 'IDENTIFY hunter2', 'IDENTIFY ••••'],
    ['nickserv@services.example.net', 'identify me hunter2', 'identify ••••'],
    ['NickServ', 'SET PASSWORD hunter2', 'SET PASSWORD ••••'],
    ['Q', 'AUTH me hunter2', 'AUTH ••••'],
  ])('hides the password sent to %s with %s', (target, text, shown) => {
    expect(redactServiceMessage(target, text)).toBe(shown);
  });

  it.each([
    ['NickServ', 'INFO me'],
    ['NickServ', 'HELP IDENTIFY'],
    ['#chan', 'identify yourself'],
    ['Carol', 'register now'],
  ])('leaves a message to %s alone: %s', (target, text) => {
    expect(redactServiceMessage(target, text)).toBe(text);
  });
});

it('knows who answers for a full service address', () => {
  expect(serviceNick('NickServ@services.dal.net')).toBe('nickserv');
});
