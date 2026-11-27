import fc from 'fast-check';

import {
  DEFAULT_NUMBER_FORMATS, MAX_NUMBER_LENGTH, NumberKind, formatNumber, formatProblems, numberReader,
} from './number-format';
import { contrastRatio } from './contrast';

/**
 * The office's number formats (docs/LGU-SETTINGS.md, "Number formats"): what
 * a format may say, the numbers it issues, and reading them back.
 */

describe('the defaults are today\'s numbers', () => {
  it('issues BP-2026-000001, E-BPCO-2026-000001 and OP-2026-000001', () => {
    expect(formatNumber(DEFAULT_NUMBER_FORMATS.permit, { prefix: 'BP', lgu: 'CAS', year: 2026, seq: 1 })).toBe('BP-2026-000001');
    expect(formatNumber(DEFAULT_NUMBER_FORMATS.application, { lgu: 'CAS', year: 2026, seq: 1 })).toBe('E-BPCO-2026-000001');
    expect(formatNumber(DEFAULT_NUMBER_FORMATS.orderOfPayment, { lgu: 'CAS', year: 2026, seq: 1 })).toBe('OP-2026-000001');
  });

  it('accepts all three', () => {
    for (const kind of ['permit', 'application', 'orderOfPayment'] as const) {
      expect(formatProblems(DEFAULT_NUMBER_FORMATS[kind], kind, 'CAS')).toEqual([]);
    }
  });
});

describe('every token', () => {
  it('writes {LGU}, {YY} and a wider {SEQ:n}', () => {
    expect(formatNumber('{LGU}-{PREFIX}/{YY}/{SEQ:8}', { prefix: 'FSEC', lgu: 'SOR', year: 2027, seq: 42 }))
      .toBe('SOR-FSEC/27/00000042');
  });

  it('writes a counter longer than its padding in full', () => {
    expect(formatNumber('OP-{YYYY}-{SEQ:4}', { lgu: 'X', year: 2026, seq: 123456 })).toBe('OP-2026-123456');
  });
});

describe('what a format may not say', () => {
  const problems = (format: string, kind: NumberKind = 'permit', code = 'CAS'): string[] => formatProblems(format, kind, code);

  it('needs exactly one counter', () => {
    expect(problems('{PREFIX}-{YYYY}')).toEqual([expect.stringContaining('{SEQ:n} exactly once')]);
    expect(problems('{PREFIX}-{YYYY}-{SEQ:4}-{SEQ:4}')).toEqual([expect.stringContaining('{SEQ:n} exactly once')]);
  });

  it('needs exactly one year, because counters restart every year', () => {
    expect(problems('{PREFIX}-{SEQ:6}')).toEqual([expect.stringContaining('exactly one year')]);
    expect(problems('{PREFIX}-{YYYY}-{YY}-{SEQ:6}')).toEqual([expect.stringContaining('exactly one year')]);
  });

  it('needs {PREFIX} in a permit number, and only there', () => {
    expect(problems('BP-{YYYY}-{SEQ:6}')).toEqual([expect.stringContaining('needs {PREFIX}')]);
    expect(problems('{PREFIX}-OP-{YYYY}-{SEQ:6}', 'orderOfPayment')).toEqual([expect.stringContaining('permit number only')]);
  });

  it('pads the counter to 4 to 8 digits', () => {
    expect(problems('{PREFIX}-{YYYY}-{SEQ:3}')).toEqual([expect.stringContaining('4 to 8 digits')]);
    expect(problems('{PREFIX}-{YYYY}-{SEQ:9}')).toEqual([expect.stringContaining('4 to 8 digits')]);
  });

  it('allows only capitals, digits, "-" and "/" as literal text', () => {
    expect(problems('{PREFIX}_{YYYY}_{SEQ:6}')).toEqual([expect.stringContaining('capital letters')]);
    expect(problems('bp-{YYYY}-{SEQ:6}', 'orderOfPayment')).toEqual([expect.stringContaining('capital letters')]);
  });

  it('names an unknown or unclosed token', () => {
    expect(problems('{PREFIX}-{YEAR}-{SEQ:6}')).toEqual([expect.stringContaining('{YEAR} is not a token')]);
    expect(problems('{PREFIX}-{YYYY-{SEQ:6}')).toEqual([expect.stringContaining('is not a token')]);
    expect(problems('{PREFIX}-{YYYY}-{SEQ:6')).toEqual([expect.stringContaining('never closed')]);
    expect(problems('{PREFIX}}-{YYYY}-{SEQ:6}')).toEqual([expect.stringContaining('"}"')]);
  });

  it('keeps a number to 40 characters, counting the longest prefix and the short code', () => {
    const long = 'MUNICIPAL-ENGINEERING-{PREFIX}-{LGU}-{YYYY}-{SEQ:8}';
    expect(problems(long, 'permit', 'CASTIL')).toEqual([expect.stringContaining(`keep it to ${MAX_NUMBER_LENGTH}`)]);
    expect(problems('{PREFIX}-{LGU}-{YYYY}-{SEQ:8}', 'permit', 'CASTIL')).toEqual([]);
  });

  it('refuses an application number that would read as a draft or an imported record', () => {
    expect(problems('DRAFT-{YYYY}-{SEQ:6}', 'application')).toEqual([expect.stringContaining('"DRAFT-"')]);
    expect(problems('{LGU}-{YYYY}-{SEQ:6}', 'application', 'PRE')).toEqual([expect.stringContaining('"PRE-"')]);
    expect(problems('{LGU}-{YYYY}-{SEQ:6}', 'application', 'CAS')).toEqual([]);
  });
});

describe('reading a number back', () => {
  it('reads the default permit format, and nothing that is not in it', () => {
    const read = numberReader(DEFAULT_NUMBER_FORMATS.permit, 'CAS');
    expect(read('BP-2024-000123')).toEqual({ prefix: 'BP', year: 2024, seq: 123 });
    expect(read(' bp-2024-000123 ')).toEqual({ prefix: 'BP', year: 2024, seq: 123 });
    expect(read('BP-2024-0123')).toBeNull();
    expect(read('Permit 123')).toBeNull();
  });

  it('reads {LGU} as the configured code and {YY} as this century', () => {
    const read = numberReader('{LGU}-{PREFIX}/{YY}/{SEQ:5}', 'SOR');
    expect(read('SOR-EP/26/00031')).toEqual({ prefix: 'EP', year: 2026, seq: 31 });
    expect(read('CAS-EP/26/00031')).toBeNull();
  });

  /** Formats the rules accept, built from their parts. */
  const formats = fc.record({
    lead: fc.stringMatching(/^[A-Z0-9]{0,4}$/),
    sep: fc.constantFrom('-', '/'),
    withLgu: fc.boolean(),
    year: fc.constantFrom('{YYYY}', '{YY}'),
    digits: fc.integer({ min: 4, max: 8 }),
    order: fc.boolean(),
  }).map(({ lead, sep, withLgu, year, digits, order }) => {
    const middle = order ? [year, '{PREFIX}'] : ['{PREFIX}', year];
    return [lead, withLgu ? '{LGU}' : '', ...middle, `{SEQ:${digits}}`].filter((part) => part !== '').join(sep);
  });

  it('gives back exactly what it wrote, for any format the rules accept', () => {
    fc.assert(fc.property(
      formats,
      fc.constantFrom('BP', 'EP', 'FSEC', 'ZLC'),
      fc.stringMatching(/^[A-Z]{2,6}$/),
      fc.integer({ min: 2000, max: 2099 }),
      fc.integer({ min: 1, max: 99_999_999 }),
      (format, prefix, lgu, year, seq) => {
        if (formatProblems(format, 'permit', lgu).length > 0) return;
        const written = formatNumber(format, { prefix, lgu, year, seq });
        expect(written.length).toBeGreaterThan(0);
        expect(numberReader(format, lgu)(written)).toEqual({ prefix, year, seq });
      },
    ));
  });
});

describe('the primary colour against white (WCAG 1.4.3)', () => {
  it('measures black and white as 21:1, and white on itself as 1:1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
  });

  it('passes the Castilla red and fails a light one', () => {
    expect(contrastRatio('#c81e2c', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ff6b6b', '#ffffff')).toBeLessThan(4.5);
    // #767676 is the familiar boundary grey: just over 4.5:1.
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
  });
});
