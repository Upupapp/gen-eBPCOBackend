import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  RECASE_ALL_CAPS, displayName, middleInitial, nameSearchWords, normaliseMiddle, normaliseNamePart,
  normaliseOneBoxName, normalisePersonName, normaliseSuffix, officialName, sortedName, splitOneBoxName,
} from './person-name';

/**
 * The shared person-name fixture (synthetic names only), the same file the
 * Esperanza and Taytay repos test against. eBPCO keeps ALL-CAPS names as
 * typed until the owner decides (ED-03), so the fixture's ALL-CAPS rows are
 * checked with `recaseAllCaps: true` for parity, and separately for eBPCO's
 * own default.
 */
interface Parts { first: string; middle: string | null; last: string; suffix: string | null }
interface Case { in: Parts; saved: Parts; display: string; sorted: string; official: string }

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../test/contract/person-names.json'), 'utf8'),
) as { cases: Case[] };

describe('the shared person-name fixture', () => {
  it.each(fixture.cases.map((c) => [c.display, c] as const))('%s', (_display, c) => {
    const saved = normalisePersonName(c.in, { recaseAllCaps: true });
    expect(saved).toEqual(c.saved);
    expect(displayName(saved)).toBe(c.display);
    expect(sortedName(saved)).toBe(c.sorted);
    expect(officialName(saved)).toBe(c.official);
  });
});

describe("eBPCO's default while the owner decides on ALL-CAPS names (ED-03)", () => {
  it('is off', () => {
    expect(RECASE_ALL_CAPS).toBe(false);
  });

  it('keeps an ALL-CAPS part as typed, but tidies its spaces', () => {
    expect(normaliseNamePart('  DE LOS   SANTOS ')).toBe('DE LOS SANTOS');
    expect(normalisePersonName({ first: 'MA. LUISA', middle: 'GARCIA', last: 'DE LOS SANTOS', suffix: 'III' }))
      .toEqual({ first: 'MA. LUISA', middle: 'GARCIA', last: 'DE LOS SANTOS', suffix: 'III' });
  });

  it('title-cases a part typed all lower, n-tilde safe', () => {
    expect(normaliseNamePart('john paul')).toBe('John Paul');
    expect(normaliseNamePart('niño')).toBe('Niño');
    expect(normaliseNamePart("o'neil-sy")).toBe("O'Neil-Sy");
  });

  it('keeps mixed case as typed', () => {
    expect(normaliseNamePart('de Guzman')).toBe('de Guzman');
    expect(normaliseNamePart('McArthur')).toBe('McArthur');
  });
});

describe('suffix and middle name', () => {
  it.each([
    ['jr', 'Jr.'], ['JR.', 'Jr.'], ['sr', 'Sr.'], ['iii', 'III'], ['V', 'V'], ['', ''], [null, ''],
  ])('suffix %p -> %p', (input, expected) => {
    expect(normaliseSuffix(input)).toBe(expected);
  });

  it('turns a one-letter middle name into an initial with a period', () => {
    expect(normaliseMiddle('b')).toBe('B.');
    expect(normaliseMiddle('B.')).toBe('B.');
    expect(middleInitial('Santos')).toBe('S.');
    expect(middleInitial('')).toBe('');
  });
});

describe('the one-box name normaliser (ED-06)', () => {
  it('trims, collapses and re-cases a name typed all lower', () => {
    expect(normaliseOneBoxName('  maria   elena  dela cruz ')).toBe('Maria Elena Dela Cruz');
    expect(normaliseOneBoxName('Maria Elena de la Cruz')).toBe('Maria Elena de la Cruz');
  });
});

describe('the one server splitter (contract rule 11)', () => {
  const split = (value: string): Record<string, unknown> => ({ ...splitOneBoxName(value) });

  it.each([
    ['Juan Dela Cruz', { first: 'Juan', middle: '', last: 'Dela Cruz', suffix: '', unsure: false }],
    ['Juan Santos Dela Cruz Jr.', { first: 'Juan', middle: 'Santos', last: 'Dela Cruz', suffix: 'Jr.', unsure: false }],
    ['Maria De Los Santos', { first: 'Maria', middle: '', last: 'De Los Santos', suffix: '', unsure: false }],
    ['Ma. Luisa Reyes', { first: 'Ma. Luisa', middle: '', last: 'Reyes', suffix: '', unsure: false }],
    ['John Paul S. Bautista', { first: 'John Paul', middle: 'S.', last: 'Bautista', suffix: '', unsure: false }],
    ['Dela Cruz, Juan S.', { first: 'Juan', middle: 'S.', last: 'Dela Cruz', suffix: '', unsure: false }],
    ['Reyes, Maria', { first: 'Maria', middle: '', last: 'Reyes', suffix: '', unsure: false }],
  ])('%s is certain', (input, expected) => {
    expect(split(input)).toEqual(expected);
  });

  it.each([
    // Four units, no initial: first or middle? A guess, flagged, never shortened.
    ['John Paul Santos Bautista', { first: 'John Paul', middle: 'Santos', last: 'Bautista', suffix: '', unsure: true }],
    // One word.
    ['Madonna', { first: 'Madonna', middle: '', last: '', suffix: '', unsure: true }],
    // A particle where the first name would be.
    ['De Leon Santos', { first: 'De Leon', middle: '', last: 'Santos', suffix: '', unsure: true }],
    // Surname first with more than one given word and no initial.
    ['Bautista, John Paul', { first: 'John Paul', middle: '', last: 'Bautista', suffix: '', unsure: true }],
  ])('%s is flagged unsure', (input, expected) => {
    expect(split(input)).toEqual(expected);
  });

  it('keeps every word of a guess', () => {
    const guess = splitOneBoxName('Anne Marie Grace Santos Reyes');
    expect(guess.unsure).toBe(true);
    expect([guess.first, guess.middle, guess.last].join(' ')).toBe('Anne Marie Grace Santos Reyes');
  });
});

describe('name search words (ED-07)', () => {
  it('lower-cases, folds accents and drops punctuation', () => {
    expect(nameSearchWords('Dela Cruz, Juan S.')).toEqual(['dela', 'cruz', 'juan', 's']);
    expect(nameSearchWords('  Peña ')).toEqual(['pena']);
    expect(nameSearchWords('')).toEqual([]);
  });
});
