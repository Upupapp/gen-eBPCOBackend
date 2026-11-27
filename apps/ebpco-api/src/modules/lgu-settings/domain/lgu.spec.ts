import { nationalList } from '../../places/national-list';
import { noticeEmail } from '../../notifications/domain/notice-email';
import { ContactVerificationMailer } from '../../identity/application/contact-verification-mailer';
import { Mailer, OutboundEmail } from '../../identity/infrastructure/mailer';
import { canonicalName } from './address';
import { LguSettings, UNCONFIGURED, emailBrandOf, identify, officialNameOf, wordingOf } from './lgu';

/**
 * The configured LGU as the rest of the system reads it: its place in the
 * national list, the words that follow from whether it is a city or a
 * municipality, and the brand its emails carry.
 */

const places = nationalList();

const configured = (psgcCode: string): LguSettings => {
  const lgu = identify(psgcCode, places);
  if (lgu === null) throw new Error(`${psgcCode} is not an LGU`);
  return { ...UNCONFIGURED, configured: true, lgu, barangays: places.barangays(psgcCode).map((b) => b.name) };
};

describe('which place a PSGC code names', () => {
  it('a municipality, with its province and both names of its region', () => {
    expect(identify('041022000', places)).toEqual({
      psgcCode: '041022000', name: 'San Jose', kind: 'municipality', officialName: 'Municipality of San Jose',
      province: { code: '041000000', name: 'Batangas' },
      region: { code: '040000000', name: 'CALABARZON', short: 'Region IV-A' },
    });
  });

  it('a city, however the PSA writes its name', () => {
    expect(officialNameOf('City of Naga', 'city')).toBe('City of Naga');
    expect(officialNameOf('Pasay City', 'city')).toBe('City of Pasay');
    expect(officialNameOf('Pasig', 'city')).toBe('City of Pasig');
  });

  it('a city in no province: an empty province rather than a wrong one', () => {
    expect(identify('129804000', places)).toMatchObject({ name: 'City of Cotabato', province: { code: '', name: '' } });
  });

  it('nothing, for a province\'s code or an unknown one', () => {
    expect(identify('041000000', places)).toBeNull();
    expect(identify('000000000', places)).toBeNull();
  });
});

describe('a barangay as people write it', () => {
  const sanJose = places.barangays('041022000').map((b) => b.name);
  it('matches without regard to case, spacing or punctuation, and answers the PSGC spelling', () => {
    expect(canonicalName(sanJose, 'GALAMAY AMO')).toBe('Galamay-Amo');
    expect(canonicalName(sanJose, ' santo  cristo ')).toBe('Santo Cristo');
    expect(canonicalName(sanJose, 'Makati')).toBeNull();
    expect(canonicalName(sanJose, '  ')).toBeNull();
  });
});

describe('the words that follow from the kind of LGU', () => {
  it('says "the Municipality" for a municipality and "the City" for a city, "the LGU" before either', () => {
    expect(wordingOf(configured('041022000'))).toMatchObject({
      theLgu: 'the Municipality', TheLgu: 'The Municipality', hall: 'the Municipal Hall',
      officialName: 'Municipality of San Jose',
    });
    expect(wordingOf(configured('051724000'))).toMatchObject({
      theLgu: 'the City', TheLgu: 'The City', hall: 'the City Hall', officialName: 'City of Naga',
    });
    expect(wordingOf(UNCONFIGURED)).toMatchObject({ theLgu: 'the LGU', officialName: 'eBPCO' });
  });
});

describe('the emails, in the LGU\'s colours and name', () => {
  it('signs the footer with the official name and province, in this year in the Philippines', () => {
    // 31 December 2026, 17:00 UTC is already 2027 in Manila.
    const at = new Date('2026-12-31T17:00:00Z');
    expect(emailBrandOf(configured('051724000'), at).footer).toBe('© 2027 City of Naga, Camarines Sur.');
    expect(emailBrandOf(UNCONFIGURED, at).footer).toBe('© 2027 eBPCO.');
  });

  it('puts the brand on a notice email', () => {
    const brand = { systemName: 'eNaga', primary: '#1d4ed8', deep: '#0b1f4d', footer: '© 2027 City of Naga, Camarines Sur.' };
    const email = noticeEmail({
      to: 'maria@example.ph', title: 'Order of Payment ready', body: 'Pay it.', firstName: 'Maria',
      referenceNumber: null, link: 'https://portal.example/payments', aboutApplication: false,
    }, brand);
    expect(email.text).toContain('Open it on the eNaga Citizen Portal:');
    expect(email.html).toContain('eNaga Citizen Portal');
    expect(email.html).toContain('linear-gradient(180deg,#1d4ed8,#0b1f4d)');
    expect(email.html).toContain('© 2027 City of Naga, Camarines Sur.');
    expect(email.html).not.toContain('San Jose');
    expect(email.html).not.toContain('#d50000');
  });

  it('puts the brand on a verification code', async () => {
    const sent: OutboundEmail[] = [];
    const mailer: Mailer = { real: true, send: (message) => { sent.push(message); return Promise.resolve(); } };
    const brand = { systemName: 'eNaga', primary: '#1d4ed8', deep: '#0b1f4d', footer: '© 2027 City of Naga, Camarines Sur.' };
    await new ContactVerificationMailer(mailer, () => Promise.resolve(brand)).sendCode('maria@example.ph', '123456');
    expect(sent[0]?.subject).toBe('Your eNaga verification code: 123456');
    expect(sent[0]?.html).toContain('© 2027 City of Naga, Camarines Sur.');
  });
});
