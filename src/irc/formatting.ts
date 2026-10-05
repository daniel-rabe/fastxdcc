/**
 * mIRC text formatting: colours, bold, underline and the rest.
 *
 * These arrive as control characters inside an ordinary message. The character itself is
 * invisible, so a client that does not understand them shows the arguments as litter —
 * `\x0304,08results` reads as `04,08results`. Search bots colour their output heavily, so
 * on a pack network this is most of what a channel looks like.
 *
 *   \x02  bold            \x1D  italic         \x1F  underline
 *   \x1E  strikethrough   \x11  monospace      \x16  reverse (swap foreground/background)
 *   \x0F  reset everything
 *   \x03  colour, as `\x03`, `\x03N`, `\x03NN`, `\x03N,M` or `\x03NN,MM`
 *   \x04  colour as six hex digits, optionally `\x04RRGGBB,RRGGBB`
 *
 * Kept pure and separate from any renderer, so the terminal UI, the GUI and the log file
 * all agree on what a line actually says.
 */

export interface FormattedSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  monospace?: boolean;
  /** CSS colour, present only when the code named one this client knows. */
  color?: string;
  background?: string;
}

const BOLD = '\x02';
const COLOR = '\x03';
const HEX_COLOR = '\x04';
const RESET = '\x0F';
const MONOSPACE = '\x11';
const REVERSE = '\x16';
const ITALIC = '\x1D';
const STRIKETHROUGH = '\x1E';
const UNDERLINE = '\x1F';

const CONTROL = new Set([
  BOLD,
  COLOR,
  HEX_COLOR,
  RESET,
  MONOSPACE,
  REVERSE,
  ITALIC,
  STRIKETHROUGH,
  UNDERLINE,
]);

/**
 * The classic sixteen mIRC colours.
 *
 * Codes 16–98 belong to an extended palette this client does not reproduce: they are still
 * parsed, so their digits never leak into the text, they simply draw in the default
 * colour. Guessing at approximate values would be worse than leaving them alone.
 */
const PALETTE: Record<number, string> = {
  0: '#ffffff',
  1: '#000000',
  2: '#00007f',
  3: '#009300',
  4: '#ff0000',
  5: '#7f0000',
  6: '#9c009c',
  7: '#fc7f00',
  8: '#ffff00',
  9: '#00fc00',
  10: '#009393',
  11: '#00ffff',
  12: '#0000fc',
  13: '#ff00ff',
  14: '#7f7f7f',
  15: '#d2d2d2',
};

interface Style {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  monospace: boolean;
  reverse: boolean;
  color?: string;
  background?: string;
}

function blankStyle(): Style {
  return {
    bold: false,
    italic: false,
    underline: false,
    strikethrough: false,
    monospace: false,
    reverse: false,
  };
}

/** Read up to two decimal digits, which is how long a colour code may be. */
function readDigits(text: string, at: number, max = 2): { value?: number; next: number } {
  let digits = '';
  let i = at;
  while (i < text.length && digits.length < max && text[i]! >= '0' && text[i]! <= '9') {
    digits += text[i];
    i++;
  }
  return digits === '' ? { next: at } : { value: Number(digits), next: i };
}

function readHex(text: string, at: number): { value?: string; next: number } {
  const candidate = text.slice(at, at + 6);
  return /^[0-9a-f]{6}$/i.test(candidate)
    ? { value: `#${candidate}`, next: at + 6 }
    : { next: at };
}

/**
 * Split a message into runs of text that share one style.
 *
 * A span is emitted whenever the style changes, so the caller can draw each run without
 * knowing anything about the control characters.
 */
export function parseFormatting(input: string): FormattedSpan[] {
  const spans: FormattedSpan[] = [];
  let style = blankStyle();
  let buffer = '';

  const flush = () => {
    if (buffer === '') return;
    // Reverse video swaps the two colours; doing it here rather than at every assignment
    // keeps the toggle from having to rewrite state it does not own.
    const color = style.reverse ? style.background : style.color;
    const background = style.reverse ? style.color : style.background;
    const span: FormattedSpan = { text: buffer };
    if (style.bold) span.bold = true;
    if (style.italic) span.italic = true;
    if (style.underline) span.underline = true;
    if (style.strikethrough) span.strikethrough = true;
    if (style.monospace) span.monospace = true;
    if (color !== undefined) span.color = color;
    if (background !== undefined) span.background = background;
    spans.push(span);
    buffer = '';
  };

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!;

    if (!CONTROL.has(ch)) {
      buffer += ch;
      i++;
      continue;
    }

    flush();
    i++;

    switch (ch) {
      case BOLD:
        style.bold = !style.bold;
        break;
      case ITALIC:
        style.italic = !style.italic;
        break;
      case UNDERLINE:
        style.underline = !style.underline;
        break;
      case STRIKETHROUGH:
        style.strikethrough = !style.strikethrough;
        break;
      case MONOSPACE:
        style.monospace = !style.monospace;
        break;
      case REVERSE:
        style.reverse = !style.reverse;
        break;
      case RESET:
        style = blankStyle();
        break;
      case COLOR: {
        const fg = readDigits(input, i);
        if (fg.value === undefined) {
          // A bare colour code clears both colours and leaves the rest of the style.
          delete style.color;
          delete style.background;
          break;
        }
        i = fg.next;
        style.color = PALETTE[fg.value];
        if (style.color === undefined) delete style.color;

        // A comma only introduces a background when digits actually follow it; otherwise
        // it is ordinary punctuation and must survive.
        if (input[i] === ',') {
          const bg = readDigits(input, i + 1);
          if (bg.value !== undefined) {
            i = bg.next;
            style.background = PALETTE[bg.value];
            if (style.background === undefined) delete style.background;
          }
        }
        break;
      }
      case HEX_COLOR: {
        const fg = readHex(input, i);
        if (fg.value === undefined) {
          delete style.color;
          delete style.background;
          break;
        }
        i = fg.next;
        style.color = fg.value;
        if (input[i] === ',') {
          const bg = readHex(input, i + 1);
          if (bg.value !== undefined) {
            i = bg.next;
            style.background = bg.value;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  flush();
  return spans;
}

/** The message with every formatting code removed, for plain-text output. */
export function stripFormatting(input: string): string {
  return parseFormatting(input)
    .map((span) => span.text)
    .join('');
}

/** True when a message carries any formatting at all, so callers can skip the work. */
export function hasFormatting(input: string): boolean {
  for (const ch of input) if (CONTROL.has(ch)) return true;
  return false;
}
