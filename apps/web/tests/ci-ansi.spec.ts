import { describe, expect, it } from 'vitest';
import { parseCiAnsi } from '../src/renderer/lib/ci-ansi';

const out = (d: string) => ({ s: 'out' as const, d });
const err = (d: string) => ({ s: 'err' as const, d });
const plain = { color: undefined, bold: false, dim: false };

// Regression: split terminal escapes in ticket CI logs rendered as bare markers.
describe('CI log ANSI rendering', () => {
  it('preserves the styles and incomplete escapes of each interleaved stream', () => {
    expect(parseCiAnsi([
      out('start \x1b['), err('warn \x1b[91'), out('33myel'), err('mred'),
      out('low\x1b'), err(' still red\x1b[m!'), out('[39m end\n'),
    ])).toEqual([
      { stream: 'out', text: 'start ', ...plain },
      { stream: 'err', text: 'warn ', ...plain },
      { stream: 'out', text: 'yel', ...plain, color: 33 },
      { stream: 'err', text: 'red', ...plain, color: 91 },
      { stream: 'out', text: 'low', ...plain, color: 33 },
      { stream: 'err', text: ' still red', ...plain, color: 91 },
      { stream: 'err', text: '!', ...plain },
      { stream: 'out', text: ' end\n', ...plain },
    ]);
  });

  it('resets intensity and foreground independently, and resets both with SGR 0', () => {
    expect(parseCiAnsi([out('\x1b[33m\x1b[1;2mA\x1b[22mB\x1b[2mC\x1b[39mD\x1b[0mE')])).toEqual([
      { stream: 'out', text: 'A', color: 33, bold: true, dim: true },
      { stream: 'out', text: 'B', ...plain, color: 33 },
      { stream: 'out', text: 'C', ...plain, color: 33, dim: true },
      { stream: 'out', text: 'D', ...plain, dim: true },
      { stream: 'out', text: 'E', ...plain },
    ]);
  });

  it('strips CSI and OSC controls across chunks while preserving text and the current style', () => {
    expect(parseCiAnsi([
      out('\x1b[36m\x1b[?25'), out('l\x1b[2K\x1b]0;window'), out(' title\x07[33m \x1b]8;;https://example.org\x1b'),
      out('\\<literal>\x1b]8;;\x1b\\\x9b1A\x9d0;title\x9c\t\n\x1b]unfinished'),
    ])).toEqual([
      { stream: 'out', text: '[33m ', ...plain, color: 36 },
      { stream: 'out', text: '<literal>', ...plain, color: 36 },
      { stream: 'out', text: '\t\n', ...plain, color: 36 },
    ]);
  });

  it('supports both foreground ranges and skips the arguments of unsupported colors', () => {
    const colors = [30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97];
    const spans = parseCiAnsi([out(`${colors.map(code => `\x1b[${code}m${code}`).join('')}\x1b[38;5;33;48;2;0;1;2mignored`)]);
    expect(spans).toEqual([
      ...colors.map(color => ({ stream: 'out', text: String(color), ...plain, color })),
      { stream: 'out', text: 'ignored', ...plain, color: 97 },
    ]);
  });
});
