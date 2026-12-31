/**
 * Reading and writing the free-text half of IRC: talking to NickServ.
 *
 * SASL answers with numerics, but services answer in prose, and every package words it
 * differently. The patterns here cover Anope, Atheme and DALnet-style services in
 * English; a network that says something else is caught by the caller's timeout.
 */

import { stripFormatting } from './formatting.js';

export type ServiceReply = 'loggedIn' | 'rejected' | 'registered';

const LOGGED_IN =
  /\byou are (?:now |already )?(?:identified|logged in|recogni[sz]ed)\b|\bpassword accepted\b|\bnow identified\b|\bsuccessfully (?:identified|logged in)\b/i;
const REJECTED =
  /\b(?:incorrect|invalid|wrong) password\b|\bpassword\b.*\b(?:incorrect|invalid|wrong)\b|\bauthentication failed\b|\baccess denied\b|\b(?:is not|isn'?t|not a) registered\b|\bno such account\b/i;
const NICK_REGISTERED = /\bnick(?:name)?\b.*\b(?:is|has been) (?:already )?(?:registered|owned)\b/i;

/** What a notice from NickServ means for us, or undefined when it is something else. */
export function classifyServiceReply(text: string): ServiceReply | undefined {
  const plain = stripFormatting(text);
  if (REJECTED.test(plain)) return 'rejected';
  if (LOGGED_IN.test(plain)) return 'loggedIn';
  if (NICK_REGISTERED.test(plain)) return 'registered';
  return undefined;
}

/** `NickServ@services.example.net` is answered by plain `NickServ`. */
export function serviceNick(service: string): string {
  return service.split('@')[0]!.toLowerCase();
}

const SECRET_COMMAND =
  /^(\s*(?:identify|id|login|auth|register|group|ghost|recover|release|regain|setpass|resetpass|set\s+(?:password|pass)|set\s+\S+\s+password))\s+\S.*$/is;

/**
 * Hide passwords in a message to network services, for anything that is shown or written
 * to a file. Everything after the command is hidden, because which argument is the
 * password differs between networks.
 */
export function redactServiceMessage(target: string, text: string): string {
  const nick = serviceNick(target);
  if (!/serv$/.test(nick) && nick !== 'q' && nick !== 'x') return text;
  return text.replace(SECRET_COMMAND, '$1 ••••');
}
