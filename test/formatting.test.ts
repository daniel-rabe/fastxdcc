/**
 * mIRC formatting codes. The cases that matter are the ones that leak litter into the
 * text when they are parsed sloppily: a comma that is punctuation rather than a colour
 * separator, a code with no arguments, and the extended palette this client does not draw
 * but must still consume.
 */

import { describe, expect, it } from 'vitest';
import {
  hasFormatting,
  parseFormatting,
  stripFormatting,
} from '../src/irc/formatting.js';

describe('stripFormatting', () => {
  it('leaves a plain message untouched', () => {
    expect(stripFormatting('nothing to see here')).toBe('nothing to see here');
  });

  it('removes a colour code and its arguments', () => {
    // The reported symptom: the control character is invisible, so its digits were being
    // shown as "0,1 2 15results found".
    const raw = '\x030,1 \x032 \x0315results found out of 797255';
    expect(stripFormatting(raw)).toBe('  results found out of 797255');
  });

  it('removes bold, italic, underline and reset', () => {
    expect(stripFormatting('\x02bold\x02 \x1Ditalic\x1D \x1Funder\x1F \x0Fplain')).toBe(
      'bold italic under plain',
    );
  });

  it('keeps a comma that is not part of a colour code', () => {
    expect(stripFormatting('\x034red, then more')).toBe('red, then more');
  });

  it('keeps digits that merely follow a reset', () => {
    // `\x03` with no digits clears the colour; the 4 is text, not an argument.
    expect(stripFormatting('a\x03 4 b')).toBe('a 4 b');
  });

  it('consumes extended palette codes rather than leaking them', () => {
    expect(stripFormatting('\x0399,88deep')).toBe('deep');
  });

  it('consumes hex colours', () => {
    expect(stripFormatting('\x04ff8800,112233orange')).toBe('orange');
  });
});

describe('parseFormatting', () => {
  it('gives a plain message one span and no styling', () => {
    expect(parseFormatting('hello')).toEqual([{ text: 'hello' }]);
  });

  it('colours a run with the classic palette', () => {
    expect(parseFormatting('\x034red')).toEqual([{ text: 'red', color: '#ff0000' }]);
  });

  it('carries a background colour', () => {
    const spans = parseFormatting('\x030,1white on black');
    expect(spans).toEqual([{ text: 'white on black', color: '#ffffff', background: '#000000' }]);
  });

  it('splits where the style changes', () => {
    expect(parseFormatting('plain\x02bold')).toEqual([
      { text: 'plain' },
      { text: 'bold', bold: true },
    ]);
  });

  it('toggles bold off again', () => {
    expect(parseFormatting('\x02on\x02off')).toEqual([
      { text: 'on', bold: true },
      { text: 'off' },
    ]);
  });

  it('drops everything on a reset', () => {
    expect(parseFormatting('\x02\x034styled\x0Fplain')).toEqual([
      { text: 'styled', bold: true, color: '#ff0000' },
      { text: 'plain' },
    ]);
  });

  it('swaps the colours for reverse video', () => {
    expect(parseFormatting('\x030,1\x16swapped')).toEqual([
      { text: 'swapped', color: '#000000', background: '#ffffff' },
    ]);
  });

  it('parses an extended colour but draws it plainly', () => {
    // Consumed so no digits leak; left uncoloured rather than guessed at.
    expect(parseFormatting('\x0352deep')).toEqual([{ text: 'deep' }]);
  });

  it('emits no empty spans', () => {
    const spans = parseFormatting('\x02\x034\x0F');
    expect(spans).toEqual([]);
  });

  it('never loses or duplicates a visible character', () => {
    for (const raw of [
      '\x030,1 \x032 \x0315results found out of 797255',
      '\x034red, then more',
      'plain text',
      '\x02\x1D\x1Fall at once\x0F',
      '',
    ]) {
      expect(stripFormatting(raw)).toBe(
        parseFormatting(raw)
          .map((s) => s.text)
          .join(''),
      );
    }
  });
});

describe('hasFormatting', () => {
  it('tells a decorated message from a plain one', () => {
    expect(hasFormatting('plain')).toBe(false);
    expect(hasFormatting('\x034red')).toBe(true);
  });
});
