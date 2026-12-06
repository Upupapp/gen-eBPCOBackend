import { z } from 'zod';

import { LIFECYCLE_STATUSES, APPLICANT_STATUSES } from '../../modules/applications/domain/lifecycle';
import { ProblemException } from '../problem/problem';
import {
  barangayLabel, barangayOfLocation, isTheLgu, matchBarangay, resolveSite, siteLocation, sitePlacesOf, type SitePlaces,
} from '../../modules/businesses/site-address';
import { identify } from '../../modules/lgu-settings/domain/lgu';
import { nationalList } from '../../modules/places/national-list';
import { paymentDisplayStatus } from '../../modules/payments/domain/payment-status';
import { emailField, looksLikeEmail, normaliseEmail } from './email';
import { nationalityField, optionalMiddleName, optionalSuffix, requiredNamePart, resolveStaffName } from './fields';
import { cleanIdentifier, identifierKey } from './identifier';
import {
  addDays, ageOn, birthDateProblem, endOfManilaDay, isRealDay, manilaDate, manilaDateOf, manilaToday, manilaYear,
  paperDate, startOfManilaDay,
} from './manila-date';
import {
  formatPhMobile, mobileSearchDigits, normaliseLandline, normalisePhMobile, optionalPhMobileField, phMobileField,
} from './phone';
import { plural, pluralWord } from './plural';
import { personSearchCondition } from './search';
import { CHOICE_LABELS, RECEIVE_BY, STATUS_COLOURS, STATUS_MAP, statusEntry } from './status-map';
import { collapseText, collapsedText, foldText, isPlaceholder, textOrNull } from './text';

const ok = <T>(schema: z.ZodType<T>, value: unknown): T => schema.parse(value);
const refused = (schema: z.ZodType<unknown>, value: unknown): string[] => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

describe('Philippine mobiles (ED-09)', () => {
  it.each([
    ['09171234567', '09171234567'], ['0917 123 4567', '09171234567'], ['0917-123-4567', '09171234567'],
    ['+63 917 123 4567', '09171234567'], ['63 917 123 4567', '09171234567'], ['917.123.4567', '09171234567'],
    ['(0917) 123-4567', '09171234567'],
  ])('%s -> %s', (input, expected) => {
    expect(normalisePhMobile(input)).toBe(expected);
  });

  it.each(['', '12345', '0817 123 4567', '0917 123 456', 'call me', '09171234567 ext 2', '917+1234567'])(
    'refuses %p', (input) => {
      expect(normalisePhMobile(input)).toBeNull();
    });

  it('shows one shape and searches on the last 10 digits', () => {
    expect(formatPhMobile('+639171234567')).toBe('0917 123 4567');
    expect(formatPhMobile('not a number')).toBe('not a number');
    expect(mobileSearchDigits('+63 917 123 4567')).toBe('9171234567');
    expect(mobileSearchDigits('12')).toBe('');
  });

  it('as zod fields: a required one refuses, an optional one treats a placeholder as nothing', () => {
    expect(ok(phMobileField, '+63 917 123 4567')).toBe('09171234567');
    expect(refused(phMobileField, '123')).toEqual(['Enter a Philippine mobile number, like 0917 123 4567.']);
    expect(ok(optionalPhMobileField, undefined)).toBeUndefined();
    expect(ok(optionalPhMobileField, ' Not provided ')).toBeUndefined();
    expect(ok(optionalPhMobileField, '0917 123 4567')).toBe('09171234567');
    expect(refused(optionalPhMobileField, '123')).toHaveLength(1);
  });
});

describe('landlines (ED-10)', () => {
  it.each([
    ['(043) 123 4567', '(043) 123 4567'], ['043-123-4567', '(043) 123 4567'],
    ['02 8123 4567', '(02) 8123 4567'], ['+63 43 123 4567', '(043) 123 4567'],
  ])('%s -> %s', (input, expected) => {
    expect(normaliseLandline(input)).toBe(expected);
  });

  it('puts a seven-digit number in the LGU\'s own area code, and only when it has one', () => {
    expect(normaliseLandline('1234567', '043')).toBe('(043) 123 4567');
    expect(normaliseLandline('123 4567', '(054)')).toBe('(054) 123 4567');
    expect(normaliseLandline('1234567')).toBeNull();
  });

  it('is not a mobile', () => {
    expect(normaliseLandline('09171234567')).toBeNull();
    expect(normaliseLandline('')).toBeNull();
  });
});

describe('emails (ED-11)', () => {
  it('trims and lower-cases on every path', () => {
    expect(normaliseEmail('  Juan.DelaCruz@Example.COM ')).toBe('juan.delacruz@example.com');
    expect(ok(emailField, ' Maria@Example.com ')).toBe('maria@example.com');
    expect(refused(emailField, 'not an email')).toHaveLength(1);
  });

  it('knows an email address when it sees one (ED-04)', () => {
    expect(looksLikeEmail('officer@lgu.test')).toBe(true);
    expect(looksLikeEmail('Juan Dela Cruz')).toBe(false);
  });
});

describe('text, placeholders and identifiers (ED-08, ED-29, ED-32, ED-37)', () => {
  it('collapses and folds', () => {
    expect(collapseText('  Sari-sari   Store  ')).toBe('Sari-sari Store');
    expect(foldText("Aling Nena's Sari-Sari")).toBe('alingnenassarisari');
    expect(foldText('Peña')).toBe('pena');
  });

  it('treats a placeholder as nothing', () => {
    for (const value of ['Not in the register', 'PENDING', 'Not provided', 'N/A', '—', ' none ']) {
      expect(isPlaceholder(value)).toBe(true);
      expect(textOrNull(value)).toBeNull();
    }
    expect(textOrNull('  Rizal   St. ')).toBe('Rizal St.');
  });

  it('collapsedText keeps the casing as typed and checks the length after trimming', () => {
    expect(ok(collapsedText(1, 10), '  aling  NENA ')).toBe('aling NENA');
    expect(refused(collapsedText(1, 10), '   ')).toHaveLength(1);
  });

  it('keys identifiers by letters and digits in capitals', () => {
    expect(identifierKey('bp 2019-0412')).toBe('BP20190412');
    expect(identifierKey('BP2019/0412')).toBe('BP20190412');
    expect(identifierKey(' - ')).toBeNull();
    expect(cleanIdentifier('  OR   123 ')).toBe('OR 123');
    expect(cleanIdentifier('   ')).toBeNull();
  });
});

describe('the Manila day (ED-22, ED-24, EV-04)', () => {
  it('turns at Manila midnight, not at 08:00', () => {
    expect(manilaDate(new Date('2026-12-05T15:59:59Z'))).toBe('2026-12-05');
    expect(manilaDate(new Date('2026-12-05T16:00:00Z'))).toBe('2026-12-06');
    expect(manilaToday(() => new Date('2026-12-31T16:30:00Z'))).toBe('2027-01-01');
    expect(manilaYear(new Date('2026-12-31T16:30:00Z'))).toBe(2027);
    expect(manilaDateOf('2026-12-05T16:00:00Z')).toBe('2026-12-06');
    expect(manilaDateOf(null)).toBeNull();
  });

  it('starts and ends a Manila day', () => {
    expect(startOfManilaDay('2026-12-06').toISOString()).toBe('2026-12-05T16:00:00.000Z');
    expect(endOfManilaDay('2026-12-06').toISOString()).toBe('2026-12-06T15:59:59.999Z');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('writes a day as papers print it (owner, EV-21)', () => {
    expect(paperDate('2026-12-06')).toBe('December 6, 2026');
    expect(paperDate('2027-01-01')).toBe('January 1, 2027');
  });

  it('knows a real day', () => {
    expect(isRealDay('2024-02-29')).toBe(true);
    expect(isRealDay('2026-02-29')).toBe(false);
    expect(isRealDay('2026-13-01')).toBe(false);
    expect(isRealDay('6 Dec 2026')).toBe(false);
  });

  it('checks a birth date the way the sign-up forms do', () => {
    expect(ageOn('2008-12-07', '2026-12-06')).toBe(17);
    expect(ageOn('2008-12-06', '2026-12-06')).toBe(18);
    expect(birthDateProblem('2008-12-06', '2026-12-06', { minimumAge: 18 })).toBeNull();
    expect(birthDateProblem('2008-12-07', '2026-12-06', { minimumAge: 18 })).toBe('You must be at least 18 years old.');
    expect(birthDateProblem('2026-12-07', '2026-12-06')).toBe('The date of birth cannot be in the future.');
    expect(birthDateProblem('1899-12-31', '2026-12-06')).toBe('Enter a date of birth after 1 January 1900.');
    expect(birthDateProblem('1990-02-30', '2026-12-06')).toBe('Enter the date of birth as a real day (YYYY-MM-DD).');
  });
});

describe('plurals (EV-22)', () => {
  it('never says "1 records" or "record(s)"', () => {
    expect(plural(1, 'record')).toBe('1 record');
    expect(plural(0, 'record')).toBe('0 records');
    expect(plural(1200, 'record')).toBe('1,200 records');
    expect(plural(2, 'business', 'businesses')).toBe('2 businesses');
    expect(pluralWord(1, 'character')).toBe('character');
  });
});

describe('save-path fields (ED-01, ED-05, ED-19)', () => {
  it('normalises a name part, a middle name and a suffix', () => {
    expect(ok(requiredNamePart, '  juan  ')).toBe('Juan');
    expect(refused(requiredNamePart, '   ')).toHaveLength(1);
    expect(ok(optionalMiddleName, 'b')).toBe('B.');
    expect(ok(optionalMiddleName, '  ')).toBeNull();
    expect(ok(optionalSuffix, 'jr')).toBe('Jr.');
    expect(ok(optionalSuffix, null)).toBeNull();
  });

  it('maps a nationality typed in any case to the list, and keeps one it does not know', () => {
    expect(ok(nationalityField, 'filipino')).toBe('Filipino');
    expect(ok(nationalityField, '  Martian ')).toBe('Martian');
  });

  it('builds a staff name from parts, and never takes an email as a name', () => {
    expect(resolveStaffName({ firstName: 'nina', middleName: 'b', lastName: 'ocampo', suffix: 'jr' }))
      .toEqual({ name: 'Nina B. Ocampo Jr.' });
    expect(resolveStaffName({ fullName: '  Nina   Ocampo ' })).toEqual({ name: 'Nina Ocampo' });
    expect(resolveStaffName({ fullName: 'nina@lgu.test' })).toHaveProperty('problem');
    expect(resolveStaffName({ firstName: 'Nina' })).toHaveProperty('problem');
  });
});

describe('the person search condition (ED-07, ED-09)', () => {
  const build = (query: string): { sql: string | null; values: unknown[] } => {
    const values: unknown[] = [];
    const sql = personSearchCondition(query, {
      nameParts: ['ap.first_name', 'ap.middle_name', 'ap.last_name', 'ap.suffix'],
      otherText: ['a.reference_number'], email: 'acc.email', mobile: 'acc.mobile_number',
    }, (value) => { values.push(value); return `$${values.length}`; });
    return { sql, values };
  };

  it('matches every word of a full name, in any order', () => {
    const { sql, values } = build('Dela Cruz, Juan');
    expect(values).toEqual(['%dela%', '%cruz%', '%juan%']);
    expect(sql).toContain(' and ');
  });

  it('matches a mobile on its last 10 digits, however it is typed', () => {
    expect(build('+63 917 123 4567').values[0]).toBe('%9171234567%');
  });

  it('matches an email when the text has an @', () => {
    expect(build('maria@example.com').sql).toContain('acc.email ilike');
  });

  it('is nothing for an empty query', () => {
    expect(build('   ').sql).toBeNull();
  });
});

/** The places of the LGU a PSGC code names, as a tenant configured for it reads them. */
function placesOf(psgcCode: string): SitePlaces {
  const places = nationalList();
  const lgu = identify(psgcCode, places);
  if (lgu === null) throw new Error(`no LGU ${psgcCode} in the national list`);
  return sitePlacesOf({ lgu, barangays: places.barangays(psgcCode).map((barangay) => barangay.name) });
}

/** The sample LGU the tests are written for (lgu-presets/sample): San Jose, Batangas. */
const SAMPLE = placesOf('041022000');
/** Another tenant: Naga City, Camarines Sur. Both lists hold a "Sabang". */
const OTHER = placesOf('051724000');

describe('site barangays (ED-12, ED-15)', () => {
  it('matches the LGU\'s own list in any case, with or without "Brgy."', () => {
    expect(matchBarangay(SAMPLE.barangays, 'bagong pook')).toBe('Bagong Pook');
    expect(matchBarangay(SAMPLE.barangays, 'Brgy. Bagong-Pook')).toBe('Bagong Pook');
    expect(matchBarangay(SAMPLE.barangays, 'Barangay Lumil')).toBe('Lumil');
    expect(matchBarangay(SAMPLE.barangays, 'Poblacion Barangay I')).toBe('Poblacion Barangay I');
    expect(matchBarangay(SAMPLE.barangays, 'Atlantis')).toBeNull();
    expect(matchBarangay(SAMPLE.barangays, '')).toBeNull();
  });

  it('uses the tenant\'s own list: a barangay of another LGU is not one of this LGU\'s', () => {
    // Abella is Naga's, Bagong Pook is San Jose's; each LGU knows only its own.
    expect(matchBarangay(SAMPLE.barangays, 'Abella')).toBeNull();
    expect(matchBarangay(OTHER.barangays, 'Abella')).toBe('Abella');
    expect(matchBarangay(OTHER.barangays, 'Bagong Pook')).toBeNull();
    expect(matchBarangay(OTHER.barangays, 'penafrancia')).toBeNull();
    expect(matchBarangay(OTHER.barangays, 'peñafrancia')).toBe('Peñafrancia');
    // The same location text names a barangay only for the LGU that has it.
    expect(barangayOfLocation('Purok 1, Abella', SAMPLE.barangays)).toBeNull();
    expect(barangayOfLocation('Purok 1, Abella', OTHER.barangays)).toBe('Abella');
    // A name both lists hold is each list's own.
    expect(barangayOfLocation('Brgy. Sabang', SAMPLE.barangays)).toBe('Sabang');
    expect(barangayOfLocation('Brgy. Sabang', OTHER.barangays)).toBe('Sabang');
    // An LGU not set up yet has no list: nothing is read out of a location.
    expect(barangayOfLocation('Brgy. Sabang', [])).toBeNull();
  });

  it('refuses a site barangay that is not the LGU\'s, naming the LGU', () => {
    const refusal = (() => {
      try {
        resolveSite({ siteBarangay: 'Abella', siteStreet: 'Purok 1' }, SAMPLE);
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(refusal).toBeInstanceOf(ProblemException);
    expect((refusal as ProblemException).fieldErrors).toEqual([
      { pointer: '/siteBarangay', message: 'Pick a barangay of San Jose from the list.' },
    ]);
    expect(resolveSite({ siteBarangay: 'Abella', siteStreet: 'Purok 1' }, OTHER)).toEqual({
      location: 'Purok 1, Barangay Abella, City of Naga, Camarines Sur', siteBarangay: 'Abella', siteStreet: 'Purok 1',
    });
  });

  it('reads a barangay out of a location only when it is sure', () => {
    expect(barangayOfLocation('12 Rizal St., Brgy. Lumil, San Jose, Batangas', SAMPLE.barangays)).toBe('Lumil');
    expect(barangayOfLocation('Purok 3, Taysan, San Jose, Batangas', SAMPLE.barangays)).toBe('Taysan');
    expect(barangayOfLocation('Taysan Road, San Jose', SAMPLE.barangays)).toBeNull();
    expect(barangayOfLocation('Somewhere, San Jose', SAMPLE.barangays)).toBeNull();
    expect(barangayOfLocation(null, SAMPLE.barangays)).toBeNull();
  });

  it('builds the location text from the LGU\'s own name and province, and labels', () => {
    expect(siteLocation('12 Rizal St.', 'Lumil', SAMPLE)).toBe('12 Rizal St., Barangay Lumil, San Jose, Batangas');
    expect(siteLocation(null, 'Lumil', SAMPLE)).toBe('Barangay Lumil, San Jose, Batangas');
    expect(barangayLabel('Lumil')).toBe('Brgy. Lumil');
    expect(barangayLabel('Lumil', 'paper')).toBe('Barangay Lumil');
  });

  it('never doubles the word for a barangay the national list spells with it', () => {
    expect(barangayLabel('Barangay 1 (Pob.)', 'paper')).toBe('Barangay 1 (Pob.)');
    expect(barangayLabel('Poblacion Barangay I')).toBe('Poblacion Barangay I');
    expect(barangayLabel('Bgy. 10 - Cabugao', 'paper')).toBe('Bgy. 10 - Cabugao');
    expect(barangayLabel('Barangka', 'paper')).toBe('Barangay Barangka');
    expect(siteLocation('5 Mabini St.', 'Barangay 1 (Pob.)', SAMPLE))
      .toBe('5 Mabini St., Barangay 1 (Pob.), San Jose, Batangas');
  });

  it('knows the LGU itself however its name is typed', () => {
    expect(isTheLgu('SAN JOSE', SAMPLE)).toBe(true);
    expect(isTheLgu('Municipality of San Jose', SAMPLE)).toBe(true);
    expect(isTheLgu('Naga City', OTHER)).toBe(true);
    expect(isTheLgu('city of naga', OTHER)).toBe(true);
    expect(isTheLgu('Naga City', SAMPLE)).toBe(false);
    expect(isTheLgu('San Jose', undefined)).toBe(false);
  });
});

describe('one status map per family (ED-33, ED-34, ED-17, EV-01)', () => {
  it('covers every lifecycle and applicant status, with a known colour', () => {
    expect(Object.keys(STATUS_MAP.application).sort()).toEqual([...LIFECYCLE_STATUSES].sort());
    expect(Object.keys(STATUS_MAP.applicantStatus).sort()).toEqual([...APPLICANT_STATUSES].sort());
    for (const family of Object.values(STATUS_MAP)) {
      for (const entry of Object.values(family)) expect(STATUS_COLOURS).toContain(entry.colour);
    }
  });

  it('shows an expired application as Expired, in red', () => {
    expect(statusEntry('applicantStatus', 'Expired')).toEqual({ label: 'Expired', colour: 'red' });
    expect(statusEntry('application', 'Revision Required').colour).toBe('amber');
  });

  it('reads an unknown key as itself, grey', () => {
    expect(statusEntry('payment', 'Partially Paid')).toEqual({ label: 'Partially Paid', colour: 'grey' });
  });

  it('shows a rejected proof of payment as Rejected', () => {
    expect(paymentDisplayStatus('Not Yet Available', new Date())).toBe('Rejected');
    expect(paymentDisplayStatus('Not Yet Available', null)).toBe('Not Yet Available');
    expect(paymentDisplayStatus('Paid', null)).toBe('Paid');
    expect(STATUS_MAP.payment.Rejected.colour).toBe('red');
  });

  it('has one pick-up / delivery key list with labels', () => {
    expect(RECEIVE_BY).toEqual(['pickup', 'delivery']);
    expect(Object.keys(CHOICE_LABELS.receiveBy)).toEqual([...RECEIVE_BY]);
  });

  it('serves the owner lists and labels (ED-16, EV-09)', () => {
    expect(Object.keys(CHOICE_LABELS.civilStatus))
      .toEqual(['Single', 'Married', 'Live-in', 'Widowed', 'Separated', 'Annulled', 'Divorced']);
    expect(Object.keys(CHOICE_LABELS.sex)).toEqual(['Male', 'Female', 'Prefer not to say']);
    expect(statusEntry('verification', 'rejected')).toEqual({ label: 'ID not accepted', colour: 'red' });
  });

  it('has a family for the officer verdict on a document, every stored key of migration 027', () => {
    expect(Object.keys(STATUS_MAP.documentReview).sort()).toEqual(['', 'Accepted', 'Expired', 'Missing', 'Rejected',
      'Revision Required', 'Submitted', 'Under Review', 'Uploaded']);
    expect(statusEntry('documentReview', '')).toEqual({ label: 'Not yet reviewed', colour: 'grey' });
    expect(statusEntry('documentReview', 'Revision Required').colour).toBe('amber');
  });
});
