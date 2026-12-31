/**
 * Finding the channels a topic names.
 *
 * Many XDCC channels only serve people who are also in a companion chat channel, and
 * announce that channel in their topic. Topics are decorated prose, so the work here is
 * telling a channel from the other things that carry a `#`: pack numbers and URL anchors.
 */

import type { ChannelConfig } from './client.js';
import { stripFormatting } from './formatting.js';
import { parseIrcUrl } from './url.js';

/** Links, including bare hosts with a path, whose `#` starts an anchor and not a channel. */
const URL_PATTERN =
  /[a-z][a-z0-9+.-]*:\/\/[^\s|<>"]+|\bwww\.[^\s|<>"]+|(?<![#\w.-])[\w-]+(?:\.[\w-]+)+\/[^\s|<>"]*/gi;

/**
 * A `#` that does not continue a word, up to whatever separates it from the next thing.
 * `|`, `/` and the angle brackets are legal in a name, but topics use them as separators.
 */
const CHANNEL_PATTERN = /(?<![\p{L}\p{N}_#])#+[^\s,:;#|/\\<>"«»•\p{Cc}]+/gu;

/** `#12`, `#3-5`: a pack to request. */
const PACK_NUMBER = /^#\d+(?:-\d*)?$/;

const TRAILING = /[.!?'*~=&]+$/;

/** Drop sentence punctuation and a closing bracket that was opened before the name. */
function trimEnd(raw: string): string {
  let name = raw.replace(TRAILING, '');
  for (const [open, close] of ['()', '[]', '{}'] as const) {
    while (name.endsWith(close!) && !name.includes(open!)) {
      name = name.slice(0, -1).replace(TRAILING, '');
    }
  }
  return name;
}

/** Networks publish several hostnames (`irc.x.net`, `irc.eu.x.net`) for one network. */
function sameNetwork(a: string, b: string): boolean {
  const [left, right] = [a.toLowerCase(), b.toLowerCase()];
  if (left === right) return true;
  const domain = (host: string) => host.split('.').slice(-2).join('.');
  const isName = (host: string) => /\.[a-z][a-z0-9-]*$/.test(host);
  return isName(left) && isName(right) && domain(left) === domain(right);
}

/**
 * The channels named in `topic`, in order and without duplicates. An `irc://` link counts
 * when it points at the network of `host`; a link to any other network does not.
 */
export function channelsInTopic(topic: string, host: string): ChannelConfig[] {
  const found = new Map<string, ChannelConfig>();
  const add = (channel: ChannelConfig) => {
    const id = channel.name.toLowerCase();
    if (!found.has(id)) found.set(id, channel);
  };

  // Links become channel names in place, so the order of the topic is kept. One with a key
  // is recorded directly, since the key has no place in the text.
  const text = stripFormatting(topic).replace(URL_PATTERN, (raw) => {
    if (!/^ircs?:/i.test(raw)) return ' ';
    try {
      const target = parseIrcUrl(trimEnd(raw.replace(/[,;:]+$/, '')));
      if (!target.channel || !sameNetwork(target.host, host)) return ' ';
      if (!target.key) return ` ${target.channel} `;
      add({ name: target.channel, key: target.key });
    } catch {
      // A malformed link names nothing we could join.
    }
    return ' ';
  });

  for (const [raw] of text.matchAll(CHANNEL_PATTERN)) {
    const name = trimEnd(raw);
    if (/^#+$/.test(name) || PACK_NUMBER.test(name)) continue;
    add({ name });
  }
  return [...found.values()];
}
