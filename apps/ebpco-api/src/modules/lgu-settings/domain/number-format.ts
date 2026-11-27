/**
 * The numbers the office issues — permits, applications, Orders of Payment —
 * written as a format the LGU chooses (docs/LGU-SETTINGS.md, "Number
 * formats"). Pure: validating a format, issuing a number from it, and reading
 * a number back.
 *
 * A format is literal text with tokens:
 *
 *   {PREFIX}  the permit type's national prefix (BP, EP, FSEC …); permit format only
 *   {LGU}     the LGU's short code
 *   {YYYY}    the year in the Philippines;  {YY} its last two digits
 *   {SEQ:n}   the counter, zero-padded to n digits (4 to 8)
 *
 * The counters themselves (`document_number_sequences`) belong to the caller:
 * this module only turns a counter into text and text back into a counter.
 */

export type NumberKind = 'permit' | 'application' | 'orderOfPayment';

export type NumberFormats = Readonly<Record<NumberKind, string>>;

/** Today's numbers: BP-2026-000001, E-BPCO-2026-000001, OP-2026-000001. */
export const DEFAULT_NUMBER_FORMATS: NumberFormats = {
  permit: '{PREFIX}-{YYYY}-{SEQ:6}',
  application: 'E-BPCO-{YYYY}-{SEQ:6}',
  orderOfPayment: 'OP-{YYYY}-{SEQ:6}',
};

export const MAX_NUMBER_LENGTH = 40;

/**
 * The longest national prefix (FSEC, FSIC). Checked against, so a format that
 * fits for BP still fits for every permit type.
 */
export const LONGEST_PREFIX = 4;

/**
 * Labels the system already gives application references of its own: a draft's
 * temporary DRAFT-…, and an imported record's PRE-…. An application number
 * starting with either would be read as one of those.
 */
const RESERVED_APPLICATION_STARTS = ['DRAFT-', 'PRE-'];

type Piece =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'prefix' }
  | { readonly kind: 'lgu' }
  | { readonly kind: 'yyyy' }
  | { readonly kind: 'yy' }
  | { readonly kind: 'seq'; readonly digits: number };

const LITERAL = /^[A-Z0-9\-/]*$/;

type Parsed = { readonly ok: true; readonly pieces: readonly Piece[] } | { readonly ok: false; readonly problem: string };

function parse(format: string): Parsed {
  const pieces: Piece[] = [];
  let rest = format;
  while (rest.length > 0) {
    const open = rest.indexOf('{');
    const literal = open < 0 ? rest : rest.slice(0, open);
    if (literal.length > 0) {
      if (literal.includes('}')) return { ok: false, problem: 'has a "}" with no "{" before it' };
      if (!LITERAL.test(literal)) {
        return {
          ok: false,
          problem: `"${literal}" may hold only capital letters A-Z, digits 0-9, "-" and "/" besides the tokens`,
        };
      }
      pieces.push({ kind: 'literal', text: literal });
    }
    if (open < 0) break;
    const close = rest.indexOf('}', open);
    if (close < 0) return { ok: false, problem: 'has a "{" that is never closed' };
    const token = rest.slice(open + 1, close);
    const seq = /^SEQ:(\d+)$/.exec(token);
    if (token === 'PREFIX') pieces.push({ kind: 'prefix' });
    else if (token === 'LGU') pieces.push({ kind: 'lgu' });
    else if (token === 'YYYY') pieces.push({ kind: 'yyyy' });
    else if (token === 'YY') pieces.push({ kind: 'yy' });
    else if (seq !== null) {
      const digits = Number(seq[1]);
      if (digits < 4 || digits > 8) return { ok: false, problem: `{SEQ:${seq[1]}} must pad to 4 to 8 digits` };
      pieces.push({ kind: 'seq', digits });
    } else {
      return { ok: false, problem: `{${token}} is not a token; use {PREFIX}, {LGU}, {YYYY}, {YY} or {SEQ:n}` };
    }
    rest = rest.slice(close + 1);
  }
  return { ok: true, pieces };
}

/**
 * Why `format` cannot be used for `kind` numbers, in words an administrator
 * can act on; empty when it can. `shortCode` is what {LGU} expands to (the
 * short code being saved with it).
 */
export function formatProblems(format: string, kind: NumberKind, shortCode: string): string[] {
  const parsed = parse(format);
  if (!parsed.ok) return [`The format ${parsed.problem}.`];
  const count = (k: Piece['kind']): number => parsed.pieces.filter((piece) => piece.kind === k).length;
  const problems: string[] = [];
  if (count('seq') !== 1) problems.push('Use {SEQ:n} exactly once: it is where the counter goes.');
  if (count('yyyy') + count('yy') !== 1) {
    problems.push('Use exactly one year, {YYYY} or {YY}: counters restart every year, so a number without one would repeat.');
  }
  if (kind === 'permit' && count('prefix') === 0) {
    problems.push('A permit number needs {PREFIX}: counters are kept per permit type.');
  }
  if (kind !== 'permit' && count('prefix') > 0) problems.push('{PREFIX} belongs in the permit number only.');
  if (kind === 'application' && problems.length === 0) {
    const sample = formatNumber(format, { lgu: shortCode, year: 2026, seq: 1 });
    const clash = RESERVED_APPLICATION_STARTS.find((reserved) => sample.startsWith(reserved));
    if (clash !== undefined) {
      problems.push(`An application number may not begin "${clash}": the system already labels drafts and imported records that way.`);
    }
  }
  if (problems.length === 0) {
    const longest = parsed.pieces.reduce((total, piece) => total + widthOf(piece, shortCode.length), 0);
    if (longest > MAX_NUMBER_LENGTH) {
      problems.push(`A number in this format can run to ${longest} characters; keep it to ${MAX_NUMBER_LENGTH}.`);
    }
  }
  return problems;
}

function widthOf(piece: Piece, shortCodeLength: number): number {
  switch (piece.kind) {
    case 'literal': return piece.text.length;
    case 'prefix': return LONGEST_PREFIX;
    case 'lgu': return shortCodeLength;
    case 'yyyy': return 4;
    case 'yy': return 2;
    case 'seq': return piece.digits;
  }
}

export interface NumberParts {
  /** The permit type's national prefix; ignored by formats without {PREFIX}. */
  readonly prefix?: string;
  /** The LGU's short code. */
  readonly lgu: string;
  readonly year: number;
  readonly seq: number;
}

function piecesOf(format: string): readonly Piece[] {
  const parsed = parse(format);
  // Formats are validated before they are saved; reaching this is a defect, not input.
  if (!parsed.ok) throw new Error(`invalid number format "${format}": ${parsed.problem}`);
  return parsed.pieces;
}

/** The number `parts` makes in `format`. A counter longer than its padding is written in full. */
export function formatNumber(format: string, parts: NumberParts): string {
  return piecesOf(format).map((piece) => {
    switch (piece.kind) {
      case 'literal': return piece.text;
      case 'prefix': return parts.prefix ?? '';
      case 'lgu': return parts.lgu;
      case 'yyyy': return String(parts.year).padStart(4, '0');
      case 'yy': return String(parts.year % 100).padStart(2, '0');
      case 'seq': return String(parts.seq).padStart(piece.digits, '0');
    }
  }).join('');
}

export interface ReadNumber {
  readonly prefix: string | null;
  readonly year: number;
  readonly seq: number;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/**
 * Reads numbers written in `format` back into their parts — a register number
 * imported from before eBPCO that is in the office's own pattern moves that
 * series' counter past it. `lgu` is the short code the {LGU} token stands for.
 * Answers null for text that is not in the format.
 */
export function numberReader(format: string, lgu: string): (text: string) => ReadNumber | null {
  let prefixSeen = false;
  const source = piecesOf(format).map((piece) => {
    switch (piece.kind) {
      case 'literal': return escape(piece.text);
      case 'prefix': {
        const group = prefixSeen ? '\\k<prefix>' : '(?<prefix>[A-Z]+)';
        prefixSeen = true;
        return group;
      }
      case 'lgu': return escape(lgu);
      case 'yyyy': return '(?<yyyy>\\d{4})';
      case 'yy': return '(?<yy>\\d{2})';
      case 'seq': return `(?<seq>\\d{${piece.digits},})`;
    }
  }).join('');
  const pattern = new RegExp(`^${source}$`);
  return (text) => {
    const groups = pattern.exec(text.trim().toUpperCase())?.groups;
    if (groups === undefined) return null;
    const year = groups['yyyy'] !== undefined ? Number(groups['yyyy']) : 2000 + Number(groups['yy']);
    return { prefix: groups['prefix'] ?? null, year, seq: Number(groups['seq']) };
  };
}
