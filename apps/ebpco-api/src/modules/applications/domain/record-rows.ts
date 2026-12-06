/**
 * The rows of a register imported from before eBPCO (migration 069), checked
 * one by one. Pure: what a row says and whether it can be taken, with the
 * reason in words a records officer can act on. The database checks
 * (duplicates, the holder, the permit type) are the import service's.
 */
import { normaliseMiddle, normaliseNamePart, normaliseSuffix } from '../../../common/standards/person-name';
import { normalisePhMobile } from '../../../common/standards/phone';
import { pesosToCentavos } from '../../payments/domain/money';
import { BUSINESS_CATEGORIES } from '../../businesses/business-categories';
import { canonicalName } from '../../lgu-settings/domain/address';

/** The largest imported amount: ₱99,999,999.99. */
const MAX_IMPORTED_CENTAVOS = 9_999_999_999;

export type ImportKind = 'permits' | 'businesses';

/** The LGU a register belongs to: its name, and its barangays as the PSGC spells them. */
export interface RegisterPlace {
  readonly name: string;
  readonly barangays: readonly string[];
}

/** One permit, clearance or certificate as the register lists it. */
export interface PermitRow {
  readonly rowNumber: number;
  readonly permitType: string;
  readonly permitNumber: string;
  readonly dateIssued: string;
  readonly surname: string;
  readonly givenName: string;
  readonly middleName?: string | null;
  readonly suffix?: string | null;
  readonly barangay: string;
  readonly businessName?: string | null;
  readonly businessRegNo?: string | null;
  readonly location?: string | null;
  readonly scopeOfWork?: string | null;
  readonly validUntil?: string | null;
  readonly orNumber?: string | null;
  readonly amountPaid?: string | number | null;
  readonly issuedBy?: string | null;
  readonly birthDate?: string | null;
  readonly mobile?: string | null;
  readonly email?: string | null;
  readonly lotTct?: string | null;
  readonly relatedPermitNo?: string | null;
  readonly registerRef?: string | null;
  readonly remarks?: string | null;
}

/** One business as the business registry lists it. */
export interface BusinessRow {
  readonly rowNumber: number;
  readonly businessName: string;
  readonly registrationNumber: string;
  readonly dateRegistered: string;
  readonly ownerSurname: string;
  readonly ownerGivenName: string;
  readonly ownerMiddleName?: string | null;
  readonly suffix?: string | null;
  readonly barangay: string;
  readonly street?: string | null;
  readonly category?: string | null;
  readonly birthDate?: string | null;
  readonly mobile?: string | null;
  readonly email?: string | null;
  readonly status?: string | null;
  readonly registerRef?: string | null;
  readonly remarks?: string | null;
}

/** The person a row names, as written. */
export interface RowPerson {
  readonly surname: string;
  readonly given: string;
  readonly middle: string | null;
  readonly suffix: string | null;
  readonly barangay: string;
  readonly birthDate: string | null;
  readonly mobile: string | null;
  readonly email: string | null;
}

export interface CheckedPermit {
  readonly person: RowPerson;
  readonly permitType: string;
  readonly permitNumber: string;
  readonly dateIssued: string;
  readonly validUntil: string | null;
  readonly businessName: string | null;
  readonly businessRegNo: string | null;
  readonly location: string | null;
  readonly scopeOfWork: string | null;
  readonly orNumber: string | null;
  /** Pesos, as the register wrote it (kept for clients that read it). */
  readonly amountPaid: number | null;
  /** The same amount in whole centavos (standards round, ED-27): money is centavos everywhere. */
  readonly amountPaidCentavos: number | null;
  readonly issuedBy: string | null;
  readonly lotTct: string | null;
  readonly relatedPermitNo: string | null;
  readonly registerRef: string | null;
  readonly remarks: string | null;
}

export interface CheckedBusiness {
  readonly person: RowPerson;
  readonly businessName: string;
  readonly registrationNumber: string;
  readonly dateRegistered: string;
  readonly street: string | null;
  readonly category: (typeof BUSINESS_CATEGORIES)[number];
  /** The register's own category when it was not one of eBPCO's and was filed under Other. */
  readonly categoryAsWritten: string | null;
  readonly status: 'Active' | 'Inactive';
  readonly registerRef: string | null;
  readonly remarks: string | null;
}

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
};

/** A real calendar date written YYYY-MM-DD, or null. */
export function isoDate(value: string | null): string | null {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}


const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function person(raw: {
  surname: unknown; given: unknown; middle: unknown; suffix: unknown; barangay: unknown;
  birthDate: unknown; mobile: unknown; email: unknown;
}, today: string, place: RegisterPlace, problems: string[]): RowPerson | null {
  const surname = text(raw.surname, 100);
  const given = text(raw.given, 100);
  if (surname === null) problems.push('the surname is blank');
  if (given === null) problems.push('the given name is blank');
  const barangayAsWritten = text(raw.barangay, 120);
  // The LGU's own spelling of a barangay the register wrote in any case or spacing.
  const barangay = barangayAsWritten === null ? null : canonicalName(place.barangays, barangayAsWritten);
  if (barangayAsWritten === null) problems.push('the barangay is blank');
  else if (barangay === null) problems.push(`"${barangayAsWritten}" is not a barangay of ${place.name}`);
  const birthAsWritten = text(raw.birthDate, 20);
  const birthDate = isoDate(birthAsWritten);
  if (birthAsWritten !== null && (birthDate === null || birthDate > today)) {
    problems.push(`the birth date "${birthAsWritten}" is not a date written YYYY-MM-DD`);
  }
  const email = text(raw.email, 200)?.toLowerCase() ?? null;
  if (email !== null && !EMAIL.test(email)) problems.push(`"${email}" is not an email address`);
  const mobile = text(raw.mobile, 30);
  if (mobile !== null && mobile.replace(/\D/g, '').length < 10) problems.push(`"${mobile}" is not a mobile number`);
  if (surname === null || given === null || barangay === null) return null;
  // Standards round (6 Dec 2026): the name parts normalised like every other
  // save (trimmed; typed all lower -> Title Case; ALL CAPS kept until the
  // owner decides), the suffix one of Jr./Sr./II-V, the email lower-cased, a
  // mobile stored 09XXXXXXXXX when it is one (else kept as written).
  const middle = text(raw.middle, 100);
  const suffix = text(raw.suffix, 10);
  return {
    surname: normaliseNamePart(surname), given: normaliseNamePart(given),
    middle: middle === null ? null : normaliseMiddle(middle),
    suffix: suffix === null ? null : normaliseSuffix(suffix), barangay,
    birthDate: birthDate !== null && birthDate <= today ? birthDate : null,
    mobile: mobile === null ? null : normalisePhMobile(mobile) ?? mobile,
    email: email !== null && EMAIL.test(email) ? email : null,
  };
}

function sentence(problems: readonly string[]): string {
  const joined = problems.join('; ');
  // "eBPCO" keeps its own capitals at the start of a sentence.
  return (joined.startsWith('eBPCO') ? joined : joined.charAt(0).toUpperCase() + joined.slice(1)) + '.';
}

/**
 * A permit row, or why it cannot be taken. `permitTypes` are the types eBPCO
 * issues (the officer maps the register's own labels to them before the
 * check); a name is matched in any case.
 */
export function checkPermitRow(
  row: PermitRow, permitTypes: readonly string[], today: string, place: RegisterPlace,
): Checked<CheckedPermit> {
  const problems: string[] = [];
  const typeAsWritten = text(row.permitType, 120);
  const permitType = typeAsWritten === null
    ? null
    : permitTypes.find((type) => type.toLowerCase() === typeAsWritten.toLowerCase()) ?? null;
  if (typeAsWritten === null) problems.push('the permit type is blank');
  else if (permitType === null) problems.push(`eBPCO does not issue a "${typeAsWritten}"; map it to one of its permit types`);

  const permitNumber = text(row.permitNumber, 40);
  if (permitNumber === null) problems.push('the permit number is blank');

  const issuedAsWritten = text(row.dateIssued, 20);
  const dateIssued = isoDate(issuedAsWritten);
  if (issuedAsWritten === null) problems.push('the date issued is blank');
  else if (dateIssued === null) problems.push(`the date issued "${issuedAsWritten}" is not a date written YYYY-MM-DD`);
  else if (dateIssued > today) problems.push('the date issued is in the future');
  else if (dateIssued < '1950-01-01') problems.push('the date issued is before 1950');

  const untilAsWritten = text(row.validUntil, 20);
  const validUntil = isoDate(untilAsWritten);
  if (untilAsWritten !== null && validUntil === null) {
    problems.push(`"valid until" "${untilAsWritten}" is not a date written YYYY-MM-DD`);
  } else if (validUntil !== null && dateIssued !== null && validUntil < dateIssued) {
    problems.push('"valid until" is before the date issued');
  }

  // ED-27: one peso parser (money.ts) -- at most two decimals, at most
  // ₱99,999,999.99 -- kept as centavos beside the pesos.
  const amountAsWritten = text(row.amountPaid, 30);
  const amountCentavos = amountAsWritten === null ? null : pesosToCentavos(amountAsWritten, MAX_IMPORTED_CENTAVOS);
  if (amountAsWritten !== null && amountCentavos === null) {
    problems.push(`the amount paid "${amountAsWritten}" is not an amount in pesos with at most two decimals`);
  }
  const amount = amountCentavos === null ? null : amountCentavos / 100;

  const holder = person({
    surname: row.surname, given: row.givenName, middle: row.middleName, suffix: row.suffix,
    barangay: row.barangay, birthDate: row.birthDate, mobile: row.mobile, email: row.email,
  }, today, place, problems);

  if (problems.length > 0 || holder === null || permitType === null || permitNumber === null || dateIssued === null) {
    return { ok: false, message: sentence(problems) };
  }
  return {
    ok: true,
    value: {
      person: holder, permitType, permitNumber, dateIssued, validUntil,
      businessName: text(row.businessName, 200), businessRegNo: text(row.businessRegNo, 60),
      location: text(row.location, 300), scopeOfWork: text(row.scopeOfWork, 500),
      orNumber: text(row.orNumber, 40), amountPaid: amount, amountPaidCentavos: amountCentavos,
      issuedBy: text(row.issuedBy, 120),
      lotTct: text(row.lotTct, 120), relatedPermitNo: text(row.relatedPermitNo, 40),
      registerRef: text(row.registerRef, 120), remarks: text(row.remarks, 500),
    },
  };
}

/** A business row, or why it cannot be taken. */
export function checkBusinessRow(row: BusinessRow, today: string, place: RegisterPlace): Checked<CheckedBusiness> {
  const problems: string[] = [];
  const businessName = text(row.businessName, 200);
  if (businessName === null) problems.push('the business name is blank');
  const registrationNumber = text(row.registrationNumber, 60);
  if (registrationNumber === null) problems.push('the DTI/SEC/CDA registration number is blank');

  const registeredAsWritten = text(row.dateRegistered, 20);
  const dateRegistered = isoDate(registeredAsWritten);
  if (registeredAsWritten === null) problems.push('the date registered is blank');
  else if (dateRegistered === null) problems.push(`the date registered "${registeredAsWritten}" is not a date written YYYY-MM-DD`);
  else if (dateRegistered > today) problems.push('the date registered is in the future');

  const categoryAsWritten = text(row.category, 60);
  const category = categoryAsWritten === null
    ? 'Other'
    : BUSINESS_CATEGORIES.find((name) => name.toLowerCase() === categoryAsWritten.toLowerCase()) ?? 'Other';

  const statusAsWritten = text(row.status, 20)?.toLowerCase() ?? 'active';
  const status = statusAsWritten === 'active' ? 'Active' : statusAsWritten === 'inactive' ? 'Inactive' : null;
  if (status === null) problems.push(`the status "${text(row.status, 20)}" is neither Active nor Inactive`);

  const owner = person({
    surname: row.ownerSurname, given: row.ownerGivenName, middle: row.ownerMiddleName, suffix: row.suffix,
    barangay: row.barangay, birthDate: row.birthDate, mobile: row.mobile, email: row.email,
  }, today, place, problems);

  if (problems.length > 0 || owner === null || businessName === null || registrationNumber === null
    || dateRegistered === null || status === null) {
    return { ok: false, message: sentence(problems) };
  }
  return {
    ok: true,
    value: {
      person: owner, businessName, registrationNumber, dateRegistered,
      street: text(row.street, 200), category,
      categoryAsWritten: categoryAsWritten !== null && categoryAsWritten !== category ? categoryAsWritten : null,
      status, registerRef: text(row.registerRef, 120), remarks: text(row.remarks, 500),
    },
  };
}

/** How a holder's name reads (as the register wrote it, with the suffix). */
export function nameAsWritten(p: Pick<RowPerson, 'surname' | 'given' | 'middle' | 'suffix'>): string {
  return [p.given, p.middle, p.surname, p.suffix].filter((part) => part !== null && part !== '').join(' ');
}
