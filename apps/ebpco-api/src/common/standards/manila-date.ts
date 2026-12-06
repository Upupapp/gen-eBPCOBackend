/**
 * THE Manila date module (standards round, 6 Dec 2026). Every "today", "this
 * year", "the day this happened" and "end of the due day" in this service is
 * the Asia/Manila calendar day, never UTC and never the server's own zone.
 *
 * Asia/Manila is UTC+08:00 all year (no daylight saving since 1978), so the
 * Manila day of an instant is the UTC day of the instant eight hours on, and
 * the end of a Manila day is 23:59:59.999+08:00. SQL uses
 * `at time zone 'Asia/Manila'` (`manilaDaySql`).
 */

export const MANILA_TIME_ZONE = 'Asia/Manila';
const OFFSET_MS = 8 * 60 * 60 * 1000;

/** The Manila calendar day of an instant, 'YYYY-MM-DD'. */
export function manilaDate(at: Date): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** Today in Manila, 'YYYY-MM-DD'. */
export function manilaToday(clock: () => Date = () => new Date()): string {
  return manilaDate(clock());
}

/** The calendar year in Manila at `at`. */
export function manilaYear(at: Date): number {
  return new Date(at.getTime() + OFFSET_MS).getUTCFullYear();
}

/** The Manila day of a stored timestamp (a Date or an ISO string); null for null or an unreadable value. */
export function manilaDateOf(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? null : manilaDate(at);
}

/** True for a real calendar day written 'YYYY-MM-DD' (no 30 February). */
export function isRealDay(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** The first instant of a Manila day. */
export function startOfManilaDay(day: string): Date {
  return new Date(`${day}T00:00:00.000+08:00`);
}

/** The last instant of a Manila day: something due "on" this day is overdue after this. */
export function endOfManilaDay(day: string): Date {
  return new Date(`${day}T23:59:59.999+08:00`);
}

/** A calendar day plus `days` (may be negative). */
export function addDays(day: string, days: number): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** SQL: the Manila calendar day of a timestamptz expression. */
export function manilaDaySql(expression: string): string {
  return `(${expression} at time zone '${MANILA_TIME_ZONE}')::date`;
}

/** SQL: today in Manila. */
export const MANILA_TODAY_SQL = `(now() at time zone '${MANILA_TIME_ZONE}')::date`;

// ── Birth dates (ED-24): one rule on the server ──────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
  'November', 'December'] as const;

/**
 * A day as papers print it (owner, EV-21): "2026-12-06" -> "December 6, 2026".
 * Screens use "Dec 6, 2026" (client side).
 */
export function paperDate(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return `${MONTHS[(month ?? 1) - 1]} ${date}, ${year}`;
}

export const EARLIEST_BIRTH_DATE = '1900-01-01';

export interface BirthDateRule {
  /** Years the person must have reached today (18 on citizen sign-up, as the clients ask). */
  readonly minimumAge?: number;
}

/** Whole years between a birth day and a day, by the calendar. */
export function ageOn(birthDate: string, day: string): number {
  const [by = 0, bm = 1, bd = 1] = birthDate.split('-').map(Number);
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

/**
 * Null when the date of birth is acceptable, else what is wrong with it: a
 * real day, on or after 1900-01-01, not after today in Manila, and (when asked)
 * old enough.
 */
export function birthDateProblem(value: string, today: string, rule: BirthDateRule = {}): string | null {
  if (!isRealDay(value)) return 'Enter the date of birth as a real day (YYYY-MM-DD).';
  if (value < EARLIEST_BIRTH_DATE) return 'Enter a date of birth after 1 January 1900.';
  if (value > today) return 'The date of birth cannot be in the future.';
  if (rule.minimumAge !== undefined && ageOn(value, today) < rule.minimumAge) {
    return `You must be at least ${rule.minimumAge} years old.`;
  }
  return null;
}
