/**
 * Names for matching records before eBPCO to people (migration 069).
 *
 * A name is always STORED as written; this is only the key two names are
 * compared on. Folded: case, accents and ñ; spacing and punctuation; the
 * surname particles a register writes either way ("Dela Cruz", "de la Cruz",
 * "Delacruz"); "Ma." for Maria and "Sto."/"Sta." for Santo/Santa; and the
 * suffix (Jr., Sr., II, III, IV) is kept apart, not part of the name.
 */

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
const GIVEN_ALIASES: Readonly<Record<string, string>> = { ma: 'maria', sto: 'santo', sta: 'santa' };

/** Lower case, no accents (ñ folds to n), letters and digits only, words split. */
function words(value: string | null | undefined): string[] {
  return (value ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((word) => word.length > 0);
}

export interface NameParts {
  readonly surname: string;
  readonly given: string;
  readonly middle?: string | null;
  readonly suffix?: string | null;
}

/** The surname as one token: "Dela Cruz", "de la Cruz" and "Delacruz" agree. */
export function surnameKey(surname: string): string {
  return words(surname).filter((word) => !SUFFIXES.has(word)).join('');
}

/** The given names, aliases expanded, as one token: "Ma. Angela" and "Maria Angela" agree. */
export function givenKey(given: string): string {
  return words(given).filter((word) => !SUFFIXES.has(word)).map((word) => GIVEN_ALIASES[word] ?? word).join('');
}

/** The first given name only, for a register that wrote "Maria" where the account says "Maria Angela". */
export function firstGivenKey(given: string): string {
  const first = words(given).filter((word) => !SUFFIXES.has(word))[0] ?? '';
  return GIVEN_ALIASES[first] ?? first;
}

/** The key two people's names are compared on: surname | given names. */
export function nameKey(parts: NameParts): string {
  return `${surnameKey(parts.surname)}|${givenKey(parts.given)}`;
}

/** A middle name agrees with another when either is missing, or one is the other's initial. */
export function middleCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = words(a).join('');
  const y = words(b).join('');
  if (x === '' || y === '') return true;
  return x === y || (x.length === 1 && y.startsWith(x)) || (y.length === 1 && x.startsWith(y));
}

/** Levenshtein distance, capped: names one slip apart (a swapped or missing letter). */
export function oneSlipApart(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const swapped = a.length === b.length && [...a].some((_, i) =>
    i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(0, i) === b.slice(0, i) && a.slice(i + 2) === b.slice(i + 2));
  if (swapped) return true;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export type MatchStrength = 'strong' | 'possible';

export interface PersonFacts extends NameParts {
  readonly birthDate?: string | null;
  readonly barangay?: string | null;
  readonly mobile?: string | null;
  readonly email?: string | null;
}

const digits = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '').slice(-10);
const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a ?? '').trim().toLowerCase() !== '' && (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/**
 * How well a register's person matches an account holder, with the reasons, or
 * null for no match. Strong: the same name AND a fact only that person would
 * share (birth date, mobile, email). Possible: the same name in the same
 * barangay, or a name one slip apart there. A conflicting birth date or middle
 * name rules a candidate out. An officer confirms every link either way.
 */
export function compare(record: PersonFacts, account: PersonFacts): { strength: MatchStrength; reasons: string[] } | null {
  const sameSurname = surnameKey(record.surname) === surnameKey(account.surname);
  const sameGiven = givenKey(record.given) === givenKey(account.given)
    || firstGivenKey(record.given) === firstGivenKey(account.given);
  const nearName = !sameSurname || !sameGiven
    ? oneSlipApart(surnameKey(record.surname), surnameKey(account.surname)) && oneSlipApart(givenKey(record.given), givenKey(account.given))
    : false;
  if (!(sameSurname && sameGiven) && !nearName) return null;
  if (!middleCompatible(record.middle, account.middle)) return null;
  if (record.birthDate && account.birthDate && record.birthDate !== account.birthDate) return null;

  const reasons: string[] = [sameSurname && sameGiven ? 'same name' : 'name one letter apart'];
  if (record.middle && account.middle) reasons.push('middle name agrees');
  const strongFacts = [
    record.birthDate && account.birthDate && record.birthDate === account.birthDate ? 'same birth date' : null,
    digits(record.mobile).length === 10 && digits(record.mobile) === digits(account.mobile) ? 'same mobile number' : null,
    same(record.email, account.email) ? 'same email' : null,
  ].filter((reason): reason is string => reason !== null);
  const sameBarangay = same(record.barangay, account.barangay);
  if (sameBarangay) reasons.push('same barangay');
  reasons.push(...strongFacts);

  if (sameSurname && sameGiven && strongFacts.length > 0) return { strength: 'strong', reasons };
  if (sameBarangay || strongFacts.length > 0) return { strength: 'possible', reasons };
  return null;
}
