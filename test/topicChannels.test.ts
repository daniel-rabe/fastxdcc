import { describe, expect, it } from 'vitest';
import { channelsInTopic } from '../src/irc/topicChannels.js';

const names = (topic: string) => channelsInTopic(topic, 'irc.example.net').map((c) => c.name);

describe('channelsInTopic', () => {
  it.each<[string, string[]]>([
    ['You MUST be in #packs-chat to download!', ['#packs-chat']],
    ['Join #chat. Or (#help), [#news] and #The.Source!', ['#chat', '#help', '#news', '#The.Source']],
    ['#a,#b|#c/#d #e:text', ['#a', '#b', '#c', '#d', '#e']],
    ['chat:#chat ##linux #[group]', ['#chat', '##linux', '#[group]']],
    ['#chat and #CHAT again', ['#chat']],
    ['\x02\x0304,01#chat\x0F | \x0312#he\x02lp\x02\x03', ['#chat', '#help']],
    ['#größe', ['#größe']],
    ['', []],
  ])('finds the channels in %j', (topic, expected) => {
    expect(names(topic)).toEqual(expected);
  });

  it.each([
    'newest: #12, packs #3-5 and #100-',
    'https://example.net/list#latest www.example.net/#top example.net/#top',
    'C# and a#b and # alone and ##',
  ])('finds none in %j', (topic) => {
    expect(names(topic)).toEqual([]);
  });

  it('follows irc links to the same network only', () => {
    expect(
      channelsInTopic(
        'irc://irc.eu.example.net/chat, irc://irc.example.net/#two irc://irc.example.net/vip?key irc://irc.other.org/no',
        'irc.example.net',
      ),
    ).toEqual([{ name: '#vip', key: 'key' }, { name: '#chat' }, { name: '#two' }]);
  });

  it('does not take different IP addresses for one network', () => {
    expect(channelsInTopic('irc://10.0.1.1/chat', '127.0.1.1')).toEqual([]);
  });
});
