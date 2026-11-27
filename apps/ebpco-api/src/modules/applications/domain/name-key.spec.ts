import { compare, middleCompatible, nameKey, oneSlipApart } from './name-key';
import { RegisterPlace, checkBusinessRow, checkPermitRow } from './record-rows';
import { nationalList } from '../../places/national-list';

/** San Jose, Batangas (PSGC 041022000), as the configured LGU would give it. */
const SAN_JOSE: RegisterPlace = {
  name: 'San Jose', barangays: nationalList().barangays('041022000').map((barangay) => barangay.name),
};

describe('names for matching records before eBPCO', () => {
  it('folds how a register writes the same name', () => {
    const key = nameKey({ surname: 'Dela Cruz', given: 'Maria Elena' });
    expect(nameKey({ surname: 'de la Cruz', given: 'Ma. Elena' })).toBe(key);
    expect(nameKey({ surname: 'DELACRUZ', given: 'maria elena' })).toBe(key);
    expect(nameKey({ surname: 'Peñaflor', given: 'José Jr.' })).toBe(nameKey({ surname: 'Penaflor', given: 'Jose' }));
  });

  it('takes a middle initial for the full middle name', () => {
    expect(middleCompatible('S.', 'Santos')).toBe(true);
    expect(middleCompatible(null, 'Santos')).toBe(true);
    expect(middleCompatible('Reyes', 'Santos')).toBe(false);
  });

  it('allows one slip of the pen, not two', () => {
    expect(oneSlipApart('bautista', 'bautsita')).toBe(true);
    expect(oneSlipApart('bautista', 'bautist')).toBe(true);
    expect(oneSlipApart('bautista', 'batsita')).toBe(false);
  });

  it('is strong only with a fact the person alone shares, and a conflict rules a match out', () => {
    const record = { surname: 'Dela Cruz', given: 'Ma. Elena', barangay: 'Poblacion Barangay I', birthDate: '1980-05-02' };
    expect(compare(record, { surname: 'dela Cruz', given: 'Maria Elena', barangay: 'Poblacion Barangay I', birthDate: '1980-05-02' }))
      .toMatchObject({ strength: 'strong' });
    expect(compare({ ...record, birthDate: null }, { surname: 'Dela Cruz', given: 'Maria Elena', barangay: 'Poblacion Barangay I' }))
      .toMatchObject({ strength: 'possible' });
    expect(compare(record, { surname: 'Dela Cruz', given: 'Maria Elena', barangay: 'Poblacion Barangay I', birthDate: '1990-01-01' }))
      .toBeNull();
    expect(compare({ ...record, birthDate: null }, { surname: 'Dela Cruz', given: 'Maria Elena', barangay: 'Lumil' }))
      .toBeNull();
  });
});

describe('a register row', () => {
  const TYPES = ['Building Permit', 'Certificate of Occupancy'];
  const base = {
    rowNumber: 2, permitType: 'building permit', permitNumber: ' BP-2019-0412 ', dateIssued: '2019-03-14',
    surname: 'Dela Cruz', givenName: 'Elena', barangay: 'POBLACION BARANGAY I',
  };

  it('takes a good row, in eBPCO\'s own spelling', () => {
    const checked = checkPermitRow(base, TYPES, '2026-10-23', SAN_JOSE);
    expect(checked).toMatchObject({ ok: true, value: { permitType: 'Building Permit', permitNumber: 'BP-2019-0412', person: { barangay: 'Poblacion Barangay I' } } });
  });

  it('says every problem with a row at once', () => {
    const checked = checkPermitRow({ ...base, dateIssued: '14/03/2019', barangay: 'Makati', amountPaid: 'free' }, TYPES, '2026-10-23', SAN_JOSE);
    expect(checked.ok).toBe(false);
    const message = (checked as { message: string }).message;
    expect(message).toContain('"14/03/2019" is not a date written YYYY-MM-DD');
    expect(message).toContain('"Makati" is not a barangay of San Jose');
    expect(message).toContain('"free" is not an amount');
  });

  it('refuses a date in the future and a validity that ends before the issue', () => {
    expect(checkPermitRow({ ...base, dateIssued: '2027-01-01' }, TYPES, '2026-10-23', SAN_JOSE)).toMatchObject({ ok: false });
    expect(checkPermitRow({ ...base, validUntil: '2018-01-01' }, TYPES, '2026-10-23', SAN_JOSE)).toMatchObject({ ok: false });
  });

  it('files a business under Other when the register\'s category is not eBPCO\'s', () => {
    const checked = checkBusinessRow({
      rowNumber: 2, businessName: 'Store', registrationNumber: 'DTI-1', dateRegistered: '2015-06-01',
      ownerSurname: 'Cruz', ownerGivenName: 'Ana', barangay: 'Lumil', category: 'Sari-sari',
    }, '2026-10-23', SAN_JOSE);
    expect(checked).toMatchObject({ ok: true, value: { category: 'Other', categoryAsWritten: 'Sari-sari', status: 'Active' } });
  });
});
