import { z } from 'zod';

import { FieldError } from '../../../common/problem/problem';
import { NationalList } from '../../places/national-list';
import { MINIMUM_CONTRAST_WITH_WHITE, contrastRatio } from './contrast';
import { DEFAULT_NUMBER_FORMATS, NumberKind, formatProblems } from './number-format';

/**
 * What an administrator sets about the LGU (docs/LGU-SETTINGS.md): the body
 * of `PUT /staff/settings/lgu`, its defaults, and every rule a value must
 * meet. Pure.
 */

/** The offices the workflow depends on. Fixed: a step names its office by key. */
export const OFFICE_KEYS = ['obo', 'zoning', 'fire', 'health', 'treasury', 'mayor'] as const;
export type OfficeKey = (typeof OFFICE_KEYS)[number];

/**
 * The blank forms an LGU may upload: one per permit type the portal offers,
 * plus the documentary-requirements checklist.
 */
export const FORM_KEYS = [
  'Building Permit', 'Architectural Permit', 'Civil / Structural Permit', 'Demolition Permit',
  'Zoning / Locational Clearance', 'Electrical Permit', 'Electronics Permit', 'Mechanical Permit',
  'Plumbing Permit', 'Sanitary Permit', 'Interior Design Permit', 'Fencing Permit', 'Sign Permit',
  'Excavation Permit', 'FSEC for Building Permit (BFP)', 'Certificate of Occupancy',
  'FSIC for Occupancy Permit (BFP)', 'checklist',
] as const;
export type FormKey = (typeof FORM_KEYS)[number];

export const isFormKey = (key: string): key is FormKey => (FORM_KEYS as readonly string[]).includes(key);

export interface Office {
  readonly name: string;
  readonly shortName: string;
  readonly email: string;
  readonly phone: string;
  readonly hours: string;
  readonly address: string;
}

export interface Signatory {
  readonly name: string;
  readonly title: string;
}

export interface Colours {
  readonly primary: string;
  readonly deep: string;
  readonly accent: string;
}

export interface Contact {
  readonly address: string;
  readonly phone: string;
  readonly email: string;
  readonly website: string;
  readonly zipCode: string;
  readonly landlineExample: string;
}

/** Everything `PUT /staff/settings/lgu` replaces. */
export interface EditableSettings {
  readonly psgcCode: string;
  readonly systemName: string;
  readonly tagline: string;
  readonly shortCode: string;
  readonly colours: Colours;
  readonly contact: Contact;
  readonly offices: Readonly<Record<OfficeKey, Office>>;
  readonly signatories: Readonly<Record<OfficeKey, Signatory>>;
  readonly numberFormats: Readonly<Record<NumberKind, string>>;
}

const office = (name: string, shortName: string): Office =>
  ({ name, shortName, email: '', phone: '', hours: '', address: '' });

/**
 * What every group reads before an LGU is set up. Neutral: no LGU's name, and
 * no "Municipal" or "City" either, since which one it is is not yet known.
 */
export const DEFAULT_SETTINGS: Omit<EditableSettings, 'psgcCode'> = {
  systemName: 'eBPCO',
  tagline: 'Electronic Building Permit and Certificate of Occupancy',
  shortCode: '',
  colours: { primary: '#1f4e8c', deep: '#0f2747', accent: '#ffe096' },
  contact: { address: '', phone: '', email: '', website: '', zipCode: '', landlineExample: '' },
  offices: {
    obo: office('Office of the Building Official', 'OBO'),
    zoning: office('Planning and Development Office (Zoning Administrator)', 'Zoning'),
    fire: office('Bureau of Fire Protection', 'BFP'),
    health: office('Health Office', 'Health Office'),
    treasury: office('Treasurer’s Office', 'Treasury'),
    mayor: office('Office of the Mayor', 'Mayor’s Office'),
  },
  signatories: {
    obo: { name: '', title: 'Building Official' },
    zoning: { name: '', title: 'Zoning Administrator' },
    fire: { name: '', title: 'Fire Marshal' },
    health: { name: '', title: 'Health Officer' },
    treasury: { name: '', title: 'Treasurer' },
    mayor: { name: '', title: 'Mayor' },
  },
  numberFormats: DEFAULT_NUMBER_FORMATS,
};

// ── The body, as zod reads it ──────────────────────────────────────────────

const text = (max: number): z.ZodDefault<z.ZodString> => z.string().trim().max(max).default('');
const optionalEmail = z.union([z.literal(''), z.string().trim().email('must be an email address').max(200)]).default('');
const colour = z.string().trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'must be a colour written #rrggbb')
  .transform((value) => value.toLowerCase());

const officeShape = z.object({
  name: z.string().trim().min(1, 'name the office').max(160),
  shortName: text(40),
  email: optionalEmail,
  phone: text(40),
  hours: text(120),
  address: text(300),
}).strict();

const signatoryShape = z.object({
  name: text(120),
  title: z.string().trim().min(1, 'give the signatory’s title').max(120),
}).strict();

const byOffice = <T extends z.ZodType>(entry: T) => z.object({
  obo: entry, zoning: entry, fire: entry, health: entry, treasury: entry, mayor: entry,
}).strict();

export const settingsBody = z.object({
  psgcCode: z.string().trim().regex(/^\d{9}$/, 'must be the 9-digit PSGC code of a city or municipality'),
  systemName: z.string().trim().min(1).max(40).default(DEFAULT_SETTINGS.systemName),
  tagline: text(120),
  shortCode: z.string().trim().regex(/^[A-Z]{2,6}$/, 'must be 2 to 6 capital letters, e.g. CAS'),
  colours: z.object({ primary: colour, deep: colour, accent: colour }).strict(),
  contact: z.object({
    address: text(300),
    phone: text(40),
    email: optionalEmail,
    website: z.union([
      z.literal(''),
      z.string().trim().max(200).regex(/^https?:\/\/\S+$/, 'must be a web address starting http:// or https://'),
    ]).default(''),
    zipCode: z.union([z.literal(''), z.string().trim().regex(/^\d{4}$/, 'a Philippine ZIP code is four digits')]).default(''),
    landlineExample: text(40),
  }).strict().default(DEFAULT_SETTINGS.contact),
  offices: byOffice(officeShape),
  signatories: byOffice(signatoryShape),
  numberFormats: z.object({
    permit: z.string().trim().min(1).max(80),
    application: z.string().trim().min(1).max(80),
    orderOfPayment: z.string().trim().min(1).max(80),
  }).strict().default(DEFAULT_NUMBER_FORMATS),
}).strict();

/**
 * What the shape cannot say: the code is a real city or municipality, the
 * primary colour is readable with white text on it, and each number format
 * can be issued. Each refusal points at the field it is about.
 */
export function settingsProblems(settings: EditableSettings, places: NationalList): FieldError[] {
  const problems: FieldError[] = [];
  if (places.lgu(settings.psgcCode) === null) {
    problems.push({
      pointer: '/psgcCode',
      message: `${settings.psgcCode} is not a city or municipality in the national list (PSGC). Choose one from the list.`,
    });
  }
  const ratio = contrastRatio(settings.colours.primary, '#ffffff');
  if (ratio < MINIMUM_CONTRAST_WITH_WHITE) {
    problems.push({
      pointer: '/colours/primary',
      message: `White text on ${settings.colours.primary} is too faint to read (contrast ${ratio.toFixed(2)}:1; `
        + `it needs at least ${MINIMUM_CONTRAST_WITH_WHITE}:1). Choose a darker colour.`,
    });
  }
  for (const kind of ['permit', 'application', 'orderOfPayment'] as const) {
    for (const message of formatProblems(settings.numberFormats[kind], kind, settings.shortCode)) {
      problems.push({ pointer: `/numberFormats/${kind}`, message });
    }
  }
  return problems;
}
