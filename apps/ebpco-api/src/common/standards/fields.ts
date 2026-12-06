import { z } from 'zod';

import { looksLikeEmail } from './email';
import {
  displayName, normaliseMiddle, normaliseNamePart, normaliseOneBoxName, normalisePersonName, normaliseSuffix,
} from './person-name';
import { collapseText } from './text';

/**
 * Zod fields for the standard (standards round, 6 Dec 2026), so every route
 * that takes a person's name or a choice saves it the same way.
 */

/** A required first or last name: normalised, then at least one character. */
export const requiredNamePart = z.string().max(100).transform((value) => normaliseNamePart(value))
  .pipe(z.string().min(1, 'Enter the name.'));

/** An optional middle name: absent leaves it alone, null or blank clears it; one letter is saved "B.". */
export const optionalMiddleName = z.string().max(100).nullable().optional()
  .transform((value) => (value === undefined ? undefined : orNullText(normaliseMiddle(value))));

/** An optional suffix (Jr., Sr., II, III, IV, V; anything else kept as typed): null or blank clears it. */
export const optionalSuffix = z.string().max(20).nullable().optional()
  .transform((value) => (value === undefined ? undefined : orNullText(normaliseSuffix(value))));

function orNullText(value: string): string | null {
  return value === '' ? null : value;
}

/**
 * The nationality list the citizen portal and app offer (their
 * ph-reference-data). A typed value in any case is saved with the list's
 * spelling ("filipino" -> "Filipino"); a value not on the list is kept as
 * typed (trimmed, all-lower re-cased), never refused.
 */
/** Sex, as the sign-up forms offer it (owner, ED-16: "Prefer not to say" stays). */
export const SEXES = ['Male', 'Female', 'Prefer not to say'] as const;

/** Civil status, the shared standard's list and order (owner, ED-16: Live-in and Annulled added). */
export const CIVIL_STATUSES = ['Single', 'Married', 'Live-in', 'Widowed', 'Separated', 'Annulled', 'Divorced'] as const;

export const NATIONALITIES = [
  'American', 'Australian', 'Bangladeshi', 'British', 'Bruneian', 'Burmese', 'Cambodian', 'Canadian', 'Chinese',
  'Emirati', 'Filipino', 'French', 'German', 'Indian', 'Indonesian', 'Italian', 'Japanese', 'Jordanian', 'Kuwaiti',
  'Lao', 'Malaysian', 'Mongolian', 'Nepalese', 'New Zealander', 'Pakistani', 'Qatari', 'Russian', 'Saudi Arabian',
  'Singaporean', 'South Korean', 'Spanish', 'Sri Lankan', 'Taiwanese', 'Thai', 'Timorese', 'Vietnamese',
] as const;

const NATIONALITY_BY_LOWER = new Map<string, string>(NATIONALITIES.map((value) => [value.toLowerCase(), value]));

export function normaliseNationality(value: string): string {
  const text = collapseText(value);
  return NATIONALITY_BY_LOWER.get(text.toLowerCase()) ?? normaliseNamePart(text);
}

export const nationalityField = z.string().max(100).transform(normaliseNationality)
  .pipe(z.string().min(1, 'Enter the nationality.'));

// ── Staff names (ED-04): one stored string, never an email ───────────────────

/**
 * The name parts a staff form may send beside (or instead of) `fullName`
 * (the shared staff rule). Sent together (first + last), they are
 * normalised and joined into the one stored name in the display format
 * ("Nina B. Ocampo Jr."); `fullName` alone works as before.
 */
export const staffNameParts = {
  firstName: z.string().max(100).optional(),
  middleName: z.string().max(100).nullable().optional(),
  lastName: z.string().max(100).optional(),
  suffix: z.string().max(20).nullable().optional(),
};

export type StaffNameResult = { readonly name: string | undefined } | { readonly problem: { pointer: string; message: string } };

/** The one stored staff name from a body, or what is wrong with it. Never an email address. */
export function resolveStaffName(body: {
  fullName?: string | undefined; firstName?: string | undefined; middleName?: string | null | undefined;
  lastName?: string | undefined; suffix?: string | null | undefined;
}): StaffNameResult {
  const hasParts = [body.firstName, body.lastName].some((part) => part !== undefined && part.trim() !== '');
  let name: string | undefined;
  if (hasParts) {
    const parts = normalisePersonName({
      first: body.firstName ?? '', middle: body.middleName ?? null, last: body.lastName ?? '', suffix: body.suffix ?? null,
    });
    if (parts.first === '' || parts.last === '') {
      return { problem: { pointer: parts.first === '' ? '/firstName' : '/lastName', message: 'Enter the first and last name.' } };
    }
    name = displayName(parts);
  } else if (body.fullName !== undefined) {
    name = normaliseOneBoxName(body.fullName);
    if (name.length < 2) return { problem: { pointer: '/fullName', message: 'Enter the full name.' } };
  }
  if (name !== undefined && looksLikeEmail(name)) {
    return { problem: { pointer: hasParts ? '/firstName' : '/fullName', message: 'A name cannot be an email address. Enter the person\'s name.' } };
  }
  return { name };
}
