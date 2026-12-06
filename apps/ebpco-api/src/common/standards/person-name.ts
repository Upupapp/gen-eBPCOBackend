/**
 * A person's name, one way everywhere (standards round, 6 Dec 2026; the
 * shared name contract the owner accepted for all his systems, copied here).
 *
 * Stored as four parts: first, middle (optional), last, suffix (optional:
 * Jr., Sr., II, III, IV, V). The server is the source of truth: every save
 * path runs `normalisePersonName`, and clients only format. Three shapes come
 * out of the same parts:
 *
 *   display   "Juan S. Dela Cruz Jr."        screens, greetings, notices
 *   sorted    "Dela Cruz, Juan S. Jr."       lists and exports (ordered by last, first, middle)
 *   official  "JUAN SANTOS DELA CRUZ JR."    papers (new permits print it: owner decision EV-11/ED-05, 6 Dec 2026)
 *
 * Capitalisation: a part typed all lower case or ALL CAPS becomes Title Case
 * ("DE LOS SANTOS" -> "De Los Santos", "NIÑO" -> "Niño"); mixed case is kept
 * exactly as typed ("de la Cruz" stays). Roman numerals stay in capitals
 * ("III"). The owner decided ALL CAPS is re-cased (ED-03, 6 Dec 2026);
 * `RECASE_ALL_CAPS` is that switch, and the shared fixture
 * (person-names.json) is the test.
 */

/** Owner decision (ED-03, 6 Dec 2026): a part typed in ALL CAPS is written in normal case. */
export const RECASE_ALL_CAPS = true;

export const NAME_SUFFIXES = ['Jr.', 'Sr.', 'II', 'III', 'IV', 'V'] as const;
export type NameSuffix = (typeof NAME_SUFFIXES)[number];

const SUFFIX_WORDS: Readonly<Record<string, NameSuffix>> = {
  jr: 'Jr.', sr: 'Sr.', ii: 'II', iii: 'III', iv: 'IV', v: 'V',
};

export interface PersonNameParts {
  readonly first: string;
  readonly middle?: string | null;
  readonly last: string;
  readonly suffix?: string | null;
}

export interface SavedPersonName {
  readonly first: string;
  readonly middle: string;
  readonly last: string;
  readonly suffix: string;
}

export interface NormaliseOptions {
  /** Re-case a part typed in ALL CAPS (default `RECASE_ALL_CAPS`, on since the owner's ED-03 decision). */
  readonly recaseAllCaps?: boolean;
}

/** Trim and collapse inner spaces; null/undefined -> "". */
export function collapseSpaces(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/gu, ' ').trim();
}

/**
 * Title Case: lower everything, then upper the first letter of each word and
 * the letter after "-" or "'". A roman numeral word (II, III, IV, VI) stays in
 * capitals. migration 083's standards_recase() is the same rule in SQL.
 */
function titleCase(value: string): string {
  return value.toLocaleLowerCase('en')
    .replace(/(^|[\s\-'’])(\p{L})/gu, (_, before: string, letter: string) => `${before}${letter.toLocaleUpperCase('en')}`)
    .replace(/(^|\s)(ii|iii|iv|vi)(?=\.?(\s|$))/giu, (_, before: string, numeral: string) => `${before}${numeral.toUpperCase()}`);
}

/**
 * One name part: trimmed, spaces collapsed, and re-cased only when it was typed
 * all lower case (or ALL CAPS, when `recaseAllCaps`). Mixed case is kept.
 */
export function normaliseNamePart(value: string | null | undefined, options: NormaliseOptions = {}): string {
  const text = collapseSpaces(value);
  if (!/\p{L}/u.test(text)) return text;
  const lower = text.toLocaleLowerCase('en');
  const upper = text.toLocaleUpperCase('en');
  if (text === lower) return titleCase(text);
  if (text === upper && (options.recaseAllCaps ?? RECASE_ALL_CAPS)) return titleCase(text);
  return text;
}

/** Jr., Sr., II, III, IV or V from any typed form (jr / JR / jr. / iv); anything else kept as typed, trimmed. */
export function normaliseSuffix(value: string | null | undefined): string {
  const text = collapseSpaces(value);
  const known = SUFFIX_WORDS[text.toLowerCase().replace(/\.$/u, '')];
  return known ?? text;
}

/** A middle name; one letter (with or without ".") is saved as the initial "B.". */
export function normaliseMiddle(value: string | null | undefined, options: NormaliseOptions = {}): string {
  const text = collapseSpaces(value);
  const initial = /^(\p{L})\.?$/u.exec(text);
  if (initial) return `${initial[1]!.toLocaleUpperCase('en')}.`;
  return normaliseNamePart(text, options);
}

/** The four parts as they are saved. Empty optional parts are "" here (the column stores null). */
export function normalisePersonName(parts: PersonNameParts, options: NormaliseOptions = {}): SavedPersonName {
  return {
    first: normaliseNamePart(parts.first, options),
    middle: normaliseMiddle(parts.middle, options),
    last: normaliseNamePart(parts.last, options),
    suffix: normaliseSuffix(parts.suffix),
  };
}

/** "" -> null, for a nullable column. */
export function orNull(value: string): string | null {
  return value === '' ? null : value;
}

/** First letter of the middle name, upper case, plus "." ("Dela Cruz" -> "D."); "" when none. */
export function middleInitial(middle: string | null | undefined): string {
  const letter = /\p{L}/u.exec(collapseSpaces(middle));
  return letter ? `${letter[0].toLocaleUpperCase('en')}.` : '';
}

const join = (...pieces: string[]): string => pieces.filter((piece) => piece !== '').join(' ');

/** "Juan S. Dela Cruz Jr." */
export function displayName(parts: PersonNameParts): string {
  return join(collapseSpaces(parts.first), middleInitial(parts.middle), collapseSpaces(parts.last), collapseSpaces(parts.suffix));
}

/** "Dela Cruz, Juan S. Jr." (no stray comma when a part is missing). */
export function sortedName(parts: PersonNameParts): string {
  const last = collapseSpaces(parts.last);
  const rest = join(collapseSpaces(parts.first), middleInitial(parts.middle), collapseSpaces(parts.suffix));
  if (last === '') return rest;
  return rest === '' ? last : `${last}, ${rest}`;
}

/** "JUAN SANTOS DELA CRUZ JR." */
export function officialName(parts: PersonNameParts): string {
  return join(collapseSpaces(parts.first), collapseSpaces(parts.middle), collapseSpaces(parts.last), collapseSpaces(parts.suffix))
    .toLocaleUpperCase('en');
}

/** Full joined name for search and matching: first middle last suffix. */
export function fullName(parts: PersonNameParts): string {
  return join(collapseSpaces(parts.first), collapseSpaces(parts.middle), collapseSpaces(parts.last), collapseSpaces(parts.suffix));
}

/**
 * A one-box name that is not split into parts (a delivery recipient, a
 * claimant, a professional, an approving official): trimmed, spaces collapsed,
 * re-cased only when typed all lower (or ALL CAPS with `recaseAllCaps`).
 */
export function normaliseOneBoxName(value: string | null | undefined, options: NormaliseOptions = {}): string {
  return normaliseNamePart(value, options);
}

// ── The one server splitter (contract rule 11) ───────────────────────────────

const PARTICLES = new Set(['de', 'del', 'dela', 'delos', 'delas', 'di', 'san', 'sta', 'sto', 'van', 'von']);
const AFTER_DE = new Set(['la', 'los', 'las']);

const bare = (word: string): string => word.toLowerCase().replace(/\.$/u, '');
const isParticle = (word: string, previous?: string): boolean =>
  PARTICLES.has(bare(word)) || (AFTER_DE.has(bare(word)) && previous !== undefined && bare(previous) === 'de');
const isInitial = (unit: string): boolean => /^\p{L}\.?$/u.test(unit);
const isMa = (word: string): boolean => bare(word) === 'ma';

export interface SplitName extends SavedPersonName {
  /** A best guess an officer should check (contract rule 11): never shortened, just flagged. */
  readonly unsure: boolean;
}

/**
 * Splits a name typed in one box into the four parts. Filipino order
 * ("Juan Santos Dela Cruz Jr."), or surname first with a comma
 * ("DELA CRUZ, JUAN S."). Certain: 2 units = first + last; 3 units = first +
 * middle + last; any number of units ending in a middle initial. A unit is a
 * word with the particles before it ("Dela Cruz", "De Los Santos"); a leading
 * "Ma." joins the next word. Flagged (`unsure`): 4+ units with no middle
 * initial, a particle where the first name would be, one word, or a
 * surname-first name with more than one given word and no initial. A guess
 * keeps every word (never shortened).
 */
export function splitOneBoxName(value: string | null | undefined, options: NormaliseOptions = {}): SplitName {
  let text = collapseSpaces(value);
  let suffix = '';
  const trailing = /^(.*?)[\s,]+(jr|sr|ii|iii|iv|v)\.?$/iu.exec(text);
  if (trailing && trailing[1]!.trim() !== '') {
    suffix = normaliseSuffix(trailing[2]);
    text = trailing[1]!.replace(/,\s*$/u, '').trim();
  }

  const finish = (first: string, middle: string, last: string, unsure: boolean): SplitName => ({
    ...normalisePersonName({ first, middle, last, suffix }, options),
    unsure,
  });

  const comma = text.indexOf(',');
  if (comma >= 0) {
    const last = text.slice(0, comma).trim();
    const given = text.slice(comma + 1).replace(/,/gu, ' ').trim().split(' ').filter((w) => w !== '');
    if (last === '' || given.length === 0) return finish(given.join(' '), '', last, true);
    const tail = given[given.length - 1]!;
    if (given.length >= 2 && isInitial(tail)) return finish(given.slice(0, -1).join(' '), tail, last, false);
    return finish(given.join(' '), '', last, given.length > 1);
  }

  const words = text.split(' ').filter((w) => w !== '');
  if (words.length === 0) return finish('', '', '', true);
  if (words.length === 1) return finish(words[0]!, '', '', true);

  // The last name: the last word plus every particle right before it.
  let start = words.length - 1;
  // `start > 1` keeps at least one word for the first name.
  while (start > 1 && isParticle(words[start - 1]!, words[start - 2])) start--;
  const last = words.slice(start).join(' ');

  // The rest, in units: particles join the next word, a leading "Ma." too.
  const units: string[] = [];
  let pending: string[] = [];
  const before = words.slice(0, start);
  before.forEach((word, index) => {
    pending.push(word);
    const joinsNext = index < before.length - 1
      && (isParticle(word, before[index - 1]) || (units.length === 0 && pending.length === 1 && isMa(word)));
    if (!joinsNext) {
      units.push(pending.join(' '));
      pending = [];
    }
  });
  if (pending.length > 0) units.push(pending.join(' '));

  const particleFirst = isParticle(before[0]!) && !isMa(before[0]!);
  if (units.length === 1) return finish(units[0]!, '', last, particleFirst);
  const tail = units[units.length - 1]!;
  if (isInitial(tail)) return finish(units.slice(0, -1).join(' '), tail, last, particleFirst);
  if (units.length === 2) return finish(units[0]!, units[1]!, last, particleFirst);
  return finish(units.slice(0, -1).join(' '), tail, last, true);
}

/**
 * The words a name search matches, one by one ("Juan Dela Cruz",
 * "Dela Cruz, Juan", "juan s. dela cruz"): lower case, accents folded,
 * punctuation dropped. Every word must appear in the person's full name.
 */
export function nameSearchWords(query: string | null | undefined): string[] {
  return (query ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((word) => word !== '');
}

interface LegalNameParts {
  readonly first?: string | null | undefined;
  readonly middle?: string | null | undefined;
  readonly last?: string | null | undefined;
  readonly suffix?: string | null | undefined;
}

/** A name's words for "is it the same legal name?": folded as for search, with "Ma." read as Maria. */
function legalNameWords(parts: LegalNameParts): string[] {
  return [parts.first, parts.middle, parts.last, parts.suffix]
    .flatMap((part) => (part ?? '').split(/\s+/u))
    .map((word) => (/^ma\.$/iu.test(word) ? 'maria' : word))
    .flatMap((word) => nameSearchWords(word));
}

/**
 * Whether two sets of name parts are the same legal name, the test for
 * whether a verified citizen's ID must be checked again. The same: case,
 * spacing, accents (ñ = n), periods ("B" / "B."), "Ma." for Maria, and the
 * same words re-sent in different parts ("Dela Cruz Jr." as last name, or
 * "Dela Cruz" + suffix "Jr."). Not the same: any word added, changed or
 * removed, the suffix included (Jr. added, changed or dropped).
 */
export function sameLegalName(before: LegalNameParts, after: LegalNameParts): boolean {
  return legalNameWords(before).join(' ') === legalNameWords(after).join(' ');
}

// ── The same formats in SQL, for names joined in a query (ED-05) ─────────────

const part = (alias: string, column: string): string => `nullif(trim(${alias}.${column}), '')`;
const initialSql = (alias: string): string => `upper(left(${part(alias, 'middle_name')}, 1)) || '.'`;

/** SQL: "Juan S. Dela Cruz Jr." from an applicants row aliased `alias`. */
export function displayNameSql(alias: string): string {
  return `concat_ws(' ', ${part(alias, 'first_name')}, ${initialSql(alias)}, ${part(alias, 'last_name')}, ${part(alias, 'suffix')})`;
}

/** SQL: "Dela Cruz, Juan S. Jr." from an applicants row aliased `alias`. */
export function sortedNameSql(alias: string): string {
  return `concat_ws(', ', ${part(alias, 'last_name')}, nullif(concat_ws(' ', ${part(alias, 'first_name')}, ${initialSql(alias)}, ${part(alias, 'suffix')}), ''))`;
}

/** SQL ORDER BY items: last, first, middle (case ignored). */
export function nameOrderSql(alias: string): string {
  return `lower(${alias}.last_name), lower(${alias}.first_name), lower(coalesce(${alias}.middle_name, ''))`;
}
