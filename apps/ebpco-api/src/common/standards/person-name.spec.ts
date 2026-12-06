import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  RECASE_ALL_CAPS, displayName, middleInitial, nameSearchWords, normaliseMiddle, normaliseNamePart,
  normaliseOneBoxName, normalisePersonName, normaliseSuffix, officialName, sameLegalName, sortedName, splitOneBoxName,
} from './person-name';

/**
 * The shared person-name fixture (synthetic names only), the same file the
 * owner's other systems test against, with eBPCO's own defaults (the
 * owner decided ALL CAPS is re-cased, ED-03).
 */
interface Parts { first: string; middle: string | null; last: string; suffix: string | null }
interface Case { in: Parts; saved: Parts; display: string; sorted: string; official: string }

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../test/contract/person-names.json'), 'utf8'),
) as { cases: Case[] };

describe('the shared person-name fixture', () => {
  it.each(fixture.cases.map((c) => [c.display, c] as const))('%s', (_display, c) => {
    const saved = normalisePersonName(c.in);
    expect(saved).toEqual(c.saved);
    expect(displayName(saved)).toBe(c.display);
    expect(sortedName(saved)).toBe(c.sorted);
    expect(officialName(saved)).toBe(c.official);
  });
});

describe("eBPCO's default: ALL CAPS is written in normal case (owner decision ED-03)", () => {
  it('is on', () => {
    expect(RECASE_ALL_CAPS).toBe(true);
  });

  it('re-cases an ALL-CAPS part on every save, n-tilde safe, roman numerals kept', () => {
    expect(normaliseNamePart('  DE LOS   SANTOS ')).toBe('De Los Santos');
    expect(normaliseNamePart('PEÑA')).toBe('Peña');
    expect(normaliseNamePart('SANTOS III')).toBe('Santos III');
    expect(normalisePersonName({ first: 'MA. LUISA', middle: 'GARCIA', last: 'DE LOS SANTOS', suffix: 'III' }))
      .toEqual({ first: 'Ma. Luisa', middle: 'Garcia', last: 'De Los Santos', suffix: 'III' });
    expect(normaliseOneBoxName('JUAN SANTOS DELA CRUZ JR.')).toBe('Juan Santos Dela Cruz Jr.');
  });

  it('can still keep ALL CAPS when asked', () => {
    expect(normaliseNamePart('DELA CRUZ', { recaseAllCaps: false })).toBe('DELA CRUZ');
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

describe('the same legal name (when a verified citizen is checked again)', () => {
  const juan = { first: 'Juan', middle: 'Santos', last: 'Dela Cruz', suffix: 'Jr.' };

  it.each([
    ['case and spacing', { first: 'JUAN', middle: ' santos ', last: 'dela   cruz', suffix: 'JR.' }],
    ['the suffix typed in the last name', { first: 'Juan', middle: 'Santos', last: 'Dela Cruz Jr.', suffix: null }],
    ['the middle name moved into the first', { first: 'Juan Santos', middle: null, last: 'Dela Cruz', suffix: 'Jr.' }],
  ])('is the same name: %s', (_why, after) => {
    expect(sameLegalName(juan, after)).toBe(true);
  });

  it('folds ñ, periods and "Ma."', () => {
    expect(sameLegalName({ first: 'Niño', last: 'Peña' }, { first: 'Nino', last: 'Pena' })).toBe(true);
    expect(sameLegalName({ first: 'Rosa', middle: 'B', last: 'Reyes' }, { first: 'Rosa', middle: 'B.', last: 'Reyes' }))
      .toBe(true);
    expect(sameLegalName({ first: 'Ma. Luisa', last: 'Reyes' }, { first: 'Maria Luisa', last: 'Reyes' })).toBe(true);
  });

  it.each([
    ['a different first name', { ...juan, first: 'Jose' }],
    ['a different middle name', { ...juan, middle: 'Bautista' }],
    ['a different last name', { ...juan, last: 'Santos' }],
    ['a suffix changed', { ...juan, suffix: 'III' }],
    ['a suffix removed', { ...juan, suffix: null }],
    ['a middle name removed', { ...juan, middle: null }],
  ])('is a different name: %s', (_why, after) => {
    expect(sameLegalName(juan, after)).toBe(false);
  });

  it('counts a suffix added as a different name', () => {
    expect(sameLegalName({ first: 'Juan', last: 'Dela Cruz' }, { first: 'Juan', last: 'Dela Cruz', suffix: 'Jr.' }))
      .toBe(false);
  });
});
