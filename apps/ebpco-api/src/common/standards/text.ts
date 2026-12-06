import { z } from 'zod';

/**
 * Typed text, one way everywhere (standards round, 6 Dec 2026).
 *
 * Business and trade names, streets: trimmed and inner spaces collapsed on
 * every save, casing kept as typed. Compared (duplicate warnings) folded:
 * case, accents, spacing and punctuation ignored. A placeholder a screen used
 * to send for "nothing" ("Not in the register", "PENDING", "Not provided",
 * "N/A", "—") is never stored as data: it is null.
 */

/** Trim and collapse inner spaces; null/undefined -> "". */
export function collapseText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/gu, ' ').trim();
}

/** The folded key two texts are compared on: "ABC  Hardware " and "abc hardware" agree. */
export function foldText(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '');
}

const PLACEHOLDERS = new Set([
  'not in the register', 'pending', 'not provided', 'not set', 'not recorded', 'n/a', 'na', 'none', '—', '-', '–',
]);

/** True for a placeholder that means "nothing" ("Not in the register", "PENDING", "Not provided", "N/A", "—"). */
export function isPlaceholder(value: string | null | undefined): boolean {
  return PLACEHOLDERS.has(collapseText(value).toLowerCase());
}

/** Collapsed text, or null when it is empty or a placeholder. */
export function textOrNull(value: string | null | undefined): string | null {
  const text = collapseText(value);
  return text === '' || isPlaceholder(text) ? null : text;
}

/** A zod string that is trimmed and space-collapsed before its length is checked. */
export function collapsedText(min: number, max: number): z.ZodType<string, string> {
  return z.string().transform(collapseText).pipe(z.string().min(min).max(max));
}
