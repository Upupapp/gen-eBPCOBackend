/**
 * Identifiers typed by people (standards round, 6 Dec 2026; the Esperanza ID
 * rule): DTI/SEC/CDA registration numbers, permit numbers, official receipt
 * numbers, ID numbers.
 *
 * The typed value is stored as typed (trimmed). Beside it a `*_key` holds the
 * letters and digits only, upper case, and EVERY lookup and duplicate check
 * compares keys: "BP 2019-0412", "bp2019-0412" and "BP-2019-0412" are one
 * number. The SQL twin is `upper(regexp_replace(value, '[^A-Za-z0-9]', '', 'g'))`
 * (migration 080's generated columns), and the two must stay identical.
 */

/** Letters and digits only, upper case; null when nothing is left. */
export function identifierKey(value: string | null | undefined): string | null {
  const key = (value ?? '').replace(/[^A-Za-z0-9]/gu, '').toUpperCase();
  return key === '' ? null : key;
}

/** The SQL expression that computes the same key as `identifierKey` for `column`. */
export function identifierKeySql(column: string): string {
  return `nullif(upper(regexp_replace(coalesce(${column}, ''), '[^A-Za-z0-9]', '', 'g')), '')`;
}

/** A typed identifier as stored: trimmed, inner spaces collapsed; null when empty. */
export function cleanIdentifier(value: string | null | undefined): string | null {
  const text = (value ?? '').replace(/\s+/gu, ' ').trim();
  return text === '' ? null : text;
}
