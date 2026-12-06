import { randomUUID } from 'node:crypto';
import { manilaYear } from '../../../common/standards/manila-date';

/**
 * An application's reference number (QA finding TC-37, 2026-10-03).
 *
 * The official number (E-BPCO-YYYY-NNNNNN by default; the LGU's format,
 * docs/LGU-SETTINGS.md) is issued when an application is
 * FILED, not when a draft is first saved: an abandoned draft used to keep the
 * number it took, leaving gaps in the official series. A draft carries a
 * temporary DRAFT-… label instead, unique like any reference, and takes the
 * next official number when it moves to Submitted (migration 079's
 * `next_application_counter`, the one place the counter comes from).
 */
export const DRAFT_REFERENCE_PREFIX = 'DRAFT-';

/** A draft's temporary label: DRAFT- and ten hex characters. */
export function draftReference(): string {
  return `${DRAFT_REFERENCE_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
}

export function isDraftReference(reference: string | null | undefined): boolean {
  return typeof reference === 'string' && reference.startsWith(DRAFT_REFERENCE_PREFIX);
}

/**
 * The SQL argument to give `next_application_counter` for the instant in
 * the SQL expression `instant`, so the year in an application number is the
 * year in the Philippines, not in UTC.
 *
 * Migrations 064 and 079 read the year `at time zone 'UTC'`, so a filing
 * between 00:00 and 07:59 on 1 January (Manila) was numbered in, and
 * continued, the previous year's series. The function only ever reads the
 * year from its argument, so it is handed the middle of the Manila year: the
 * same year read in UTC or in Manila, which keeps this right after a later
 * migration moves the function itself to 'Asia/Manila'.
 */
export function manilaReferenceInstant(instant: string): string {
  return `make_timestamptz(extract(year from ${instant}::timestamptz at time zone 'Asia/Manila')::int, 7, 1, 0, 0, 0, 'UTC')`;
}

/**
 * The calendar year in the Philippines at `at`, for the YYYY in a permit or Order of
 * Payment number. The same rule as `manilaReferenceInstant`, done in
 * TypeScript where the number is built in TypeScript: `getUTCFullYear()`
 * numbered anything issued between 00:00 and 07:59 on 1 January (Manila) in
 * the previous year's series, and `getFullYear()` used whatever time zone the
 * server happened to run in.
 *
 * Asia/Manila is UTC+08:00 all year (no daylight saving since 1978), so the
 * Manila year is the UTC year of the instant eight hours on.
 */
export function manilaYearOf(at: Date): number {
  return manilaYear(at);
}
