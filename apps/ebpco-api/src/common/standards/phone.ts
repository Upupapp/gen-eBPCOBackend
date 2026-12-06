import { z } from 'zod';

/**
 * Philippine phone numbers, one shape each (standards round, 6 Dec 2026).
 *
 * Mobile: STORED 09XXXXXXXXX on every path. Typed as +639…, 639…, 09… or the
 * bare ten digits 9…, with spaces, dashes, dots or brackets, it is the same
 * number. Shown "0917 123 4567". Searched on its last ten digits, so a number
 * stored before this rule in another shape is still found.
 *
 * Landline: one shape, "(043) 123 4567" ("(02) 8123 4567" for Metro Manila).
 */

export const PH_MOBILE_MESSAGE = 'Enter a Philippine mobile number, like 0917 123 4567.';
export const PH_MOBILE_STORED = /^09\d{9}$/u;

/** 09XXXXXXXXX, or null when the text is not a Philippine mobile number. */
export function normalisePhMobile(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  if (text === '' || /[^\d\s\-.()+]/u.test(text)) return null;
  if (text.indexOf('+') > 0) return null;
  const digits = text.replace(/\D/gu, '');
  const match = /^(?:63|0)?(9\d{9})$/u.exec(digits);
  return match ? `0${match[1]}` : null;
}

/** "0917 123 4567"; a value that is not a mobile is returned trimmed, as typed. */
export function formatPhMobile(value: string | null | undefined): string {
  const mobile = normalisePhMobile(value);
  if (mobile === null) return (value ?? '').trim();
  return `${mobile.slice(0, 4)} ${mobile.slice(4, 7)} ${mobile.slice(7)}`;
}

/** The last ten digits, what a mobile search compares ("" when there are fewer than 4 digits). */
export function mobileSearchDigits(value: string | null | undefined): string {
  const digits = (value ?? '').replace(/\D/gu, '');
  return digits.length >= 4 ? digits.slice(-10) : '';
}

/** A zod field: any accepted typing in, 09XXXXXXXXX out; anything else is refused with one message. */
export const phMobileField = z.string().max(40).transform((value, ctx) => {
  const mobile = normalisePhMobile(value);
  if (mobile === null) {
    ctx.addIssue({ code: 'custom', message: PH_MOBILE_MESSAGE });
    return z.NEVER;
  }
  return mobile;
});

/**
 * "(043) 123 4567". Ten digits with the leading 0 (area code + number), or the
 * nine without it; seven digits alone are a local number, in `localAreaCode`
 * (the LGU's own, e.g. "043" from its settings' landline example) when one is
 * given, else not a full number. Null when the text is not a landline number.
 */
export function normaliseLandline(value: string | null | undefined, localAreaCode?: string | null): string | null {
  const text = (value ?? '').trim();
  if (text === '' || /[^\d\s\-.()+]/u.test(text)) return null;
  let digits = text.replace(/\D/gu, '');
  if (digits.startsWith('63') && digits.length === 11) digits = `0${digits.slice(2)}`;
  const area = (localAreaCode ?? '').replace(/\D/gu, '');
  if (digits.length === 7 && /^0\d{2}$/u.test(area)) digits = `${area}${digits}`;
  if (digits.length === 9 && !digits.startsWith('0')) digits = `0${digits}`;
  if (digits.length !== 10 || !digits.startsWith('0') || digits.startsWith('09')) return null;
  if (digits.startsWith('02')) return `(02) ${digits.slice(2, 6)} ${digits.slice(6)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)} ${digits.slice(6)}`;
}

const PLACEHOLDER = /^(not provided|none|n\/a|na|-|—)$/iu;

/**
 * An optional mobile: stored 09XXXXXXXXX; absent, blank or a placeholder
 * ("Not provided", "N/A") is no number; anything else is refused.
 */
export const optionalPhMobileField = z.string().max(40).optional().transform((value, ctx) => {
  const text = (value ?? '').trim();
  if (text === '' || PLACEHOLDER.test(text)) return undefined;
  const mobile = normalisePhMobile(text);
  if (mobile === null) {
    ctx.addIssue({ code: 'custom', message: PH_MOBILE_MESSAGE });
    return z.NEVER;
  }
  return mobile;
});

