import { z } from 'zod';

/**
 * Email addresses, one way everywhere (standards round, 6 Dec 2026): trimmed
 * and lower-cased on EVERY save path, so one address reads the same on every
 * record. Sign-in and uniqueness already compared `email_normalised`; this
 * makes the stored, displayed value agree with it. One pattern: zod's.
 */

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Trimmed, checked, lower-cased. */
export const emailField = z.string().trim().email().max(320).transform(normaliseEmail);

/** True when the text looks like an email address (a person's name must never be one). */
export function looksLikeEmail(value: string | null | undefined): boolean {
  return /@/u.test(value ?? '');
}
