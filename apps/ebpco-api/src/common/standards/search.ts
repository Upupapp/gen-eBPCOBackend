import { nameSearchWords } from './person-name';

/**
 * One search rule for people (standards round, 6 Dec 2026; ED-07, ED-09):
 *
 * - a full name matches word by word, in any order and any case, accents
 *   folded: "Juan Dela Cruz", "Dela Cruz, Juan", "juan s. dela cruz" all find
 *   Juan Santos Dela Cruz Jr.;
 * - a mobile number matches on its last ten digits, however either side was
 *   typed or stored ("0917 123 4567", "+63 917-123-4567");
 * - anything with an "@" matches the email.
 */

const ACCENTED = 'áàâäãéèêëíìîïóòôöõúùûüñ';
const PLAIN = 'aaaaaeeeeiiiiooooouuuun';

/** SQL: lower case, accents folded. */
export function foldSql(expression: string): string {
  return `translate(lower(${expression}), '${ACCENTED}', '${PLAIN}')`;
}

/** SQL: the last ten digits of a stored number. */
export function mobileDigitsSql(expression: string): string {
  return `right(regexp_replace(coalesce(${expression}, ''), '[^0-9]', '', 'g'), 10)`;
}

const escapeLike = (value: string): string => value.replace(/([\\%_])/gu, '\\$1');

export interface PersonSearchColumns {
  /** SQL expressions of the name parts (first, middle, last, suffix), joined with spaces for matching. */
  readonly nameParts: readonly string[];
  /** Other text a word may match instead of the name (a reference number, a business name). */
  readonly otherText?: readonly string[];
  readonly email?: string;
  readonly mobile?: string;
}

/**
 * The SQL condition for a person search, or null for an empty query. `bind`
 * adds a parameter and returns its placeholder.
 */
export function personSearchCondition(
  query: string | null | undefined,
  columns: PersonSearchColumns,
  bind: (value: unknown) => string,
): string | null {
  const text = (query ?? '').trim();
  if (text === '') return null;

  const alternatives: string[] = [];
  const digits = text.replace(/\D/gu, '');
  if (columns.mobile !== undefined && digits.length >= 4 && /^[\d\s\-.()+]+$/u.test(text)) {
    alternatives.push(`${mobileDigitsSql(columns.mobile)} like ${bind(`%${digits.slice(-10)}%`)}`);
  }
  if (columns.email !== undefined && text.includes('@')) {
    alternatives.push(`${columns.email} ilike ${bind(`%${escapeLike(text)}%`)} escape '\\'`);
  }

  const words = nameSearchWords(text);
  if (words.length > 0) {
    const name = foldSql(`concat_ws(' ', ${columns.nameParts.join(', ')})`);
    const others = [...(columns.otherText ?? []), ...(columns.email !== undefined ? [columns.email] : [])];
    const perWord = words.map((word) => {
      const term = bind(`%${escapeLike(word)}%`);
      const options = [`${name} like ${term} escape '\\'`,
        ...others.map((other) => `${foldSql(`coalesce(${other}, '')`)} like ${term} escape '\\'`)];
      return `(${options.join(' or ')})`;
    });
    alternatives.push(`(${perWord.join(' and ')})`);
  } else if (alternatives.length === 0) {
    // No word to match ("%", "_", "-"): the text itself, literally -- a
    // search is never widened to everyone because it held only punctuation.
    const name = foldSql(`concat_ws(' ', ${columns.nameParts.join(', ')})`);
    const term = bind(`%${escapeLike(text.toLowerCase())}%`);
    const others = [...(columns.otherText ?? []), ...(columns.email !== undefined ? [columns.email] : [])];
    const options = [`${name} like ${term} escape '\\'`,
      ...others.map((other) => `${foldSql(`coalesce(${other}, '')`)} like ${term} escape '\\'`)];
    alternatives.push(`(${options.join(' or ')})`);
  }
  return alternatives.length === 0 ? null : `(${alternatives.join(' or ')})`;
}
