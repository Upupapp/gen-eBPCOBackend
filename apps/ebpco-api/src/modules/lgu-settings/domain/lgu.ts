import { LguKind, NationalList, regionNames } from '../../places/national-list';
import { DEFAULT_SETTINGS, EditableSettings, OfficeKey } from './settings';

/**
 * The configured LGU as the rest of the system reads it: the stored settings,
 * the place they name resolved against the national list, and the words that
 * follow from it ("the Municipality" or "the City"). Pure.
 */

export interface LguIdentity {
  readonly psgcCode: string;
  /** The PSGC name: "Castilla", "City of Sorsogon", "Pasay City". */
  readonly name: string;
  readonly kind: LguKind;
  /** "Municipality of Castilla", "City of Sorsogon". */
  readonly officialName: string;
  /** The province, or for Metro Manila its district ("First District"). */
  readonly province: { readonly code: string; readonly name: string };
  readonly region: { readonly code: string; readonly name: string; readonly short: string };
}

/** The settings in force, resolved. `lgu` is null until an administrator sets one. */
export interface LguSettings extends Omit<EditableSettings, 'psgcCode'> {
  readonly configured: boolean;
  readonly lgu: LguIdentity | null;
  /** The configured LGU's barangays by their PSGC spelling, sorted; empty when not configured. */
  readonly barangays: readonly string[];
  readonly updatedAt: Date | null;
  readonly updatedBy: string | null;
}

/** A configured LGU: what an address is checked against. */
export interface ConfiguredLgu extends LguSettings {
  readonly configured: true;
  readonly lgu: LguIdentity;
}

export const UNCONFIGURED: LguSettings = {
  ...DEFAULT_SETTINGS,
  configured: false,
  lgu: null,
  barangays: [],
  updatedAt: null,
  updatedBy: null,
};

/** "Municipality of X", or the city's name as the PSA writes it ("City of X"). */
export function officialNameOf(name: string, kind: LguKind): string {
  if (kind === 'municipality') return `Municipality of ${name}`;
  if (/^City of /i.test(name)) return name;
  const bare = name.replace(/\s+City$/i, '');
  return `City of ${bare}`;
}

/** The place a PSGC code names, or null when it names no city or municipality. */
export function identify(psgcCode: string, places: NationalList): LguIdentity | null {
  const lgu = places.lgu(psgcCode);
  if (lgu === null) return null;
  const province = lgu.provinceCode === null ? null : places.province(lgu.provinceCode);
  const region = places.region(lgu.regionCode);
  const names = region === null ? { name: '', short: '' } : regionNames(region);
  return {
    psgcCode: lgu.code,
    name: lgu.name,
    kind: lgu.kind,
    officialName: officialNameOf(lgu.name, lgu.kind),
    // Empty for the two cities in no province (Cotabato City, Isabela City).
    province: { code: province?.code ?? '', name: province?.name ?? '' },
    region: { code: lgu.regionCode, ...names },
  };
}

export function isConfigured(settings: LguSettings): settings is ConfiguredLgu {
  return settings.configured && settings.lgu !== null;
}

// ── Words ──────────────────────────────────────────────────────────────────

/**
 * How user-facing text names the LGU. A city is not a municipality, so
 * nothing that reaches a citizen says "the Municipality" without knowing.
 */
export interface LguWording {
  /** "the Municipality", "the City", or "the LGU" before one is set. */
  readonly theLgu: string;
  /** The same, capitalised for the start of a sentence. */
  readonly TheLgu: string;
  /** "the Municipal Hall", "the City Hall", or "the city or municipal hall". */
  readonly hall: string;
  /** "Municipality of Castilla"; the system's name before an LGU is set. */
  readonly officialName: string;
  /** Each office's name, as the settings give it. */
  readonly office: Readonly<Record<OfficeKey, string>>;
}

export function wordingOf(settings: LguSettings): LguWording {
  const kind = settings.lgu?.kind ?? null;
  const theLgu = kind === 'city' ? 'the City' : kind === 'municipality' ? 'the Municipality' : 'the LGU';
  return {
    theLgu,
    TheLgu: theLgu.charAt(0).toUpperCase() + theLgu.slice(1),
    hall: kind === 'city' ? 'the City Hall' : kind === 'municipality' ? 'the Municipal Hall' : 'the city or municipal hall',
    officialName: settings.lgu?.officialName ?? settings.systemName,
    office: {
      obo: settings.offices.obo.name,
      zoning: settings.offices.zoning.name,
      fire: settings.offices.fire.name,
      health: settings.offices.health.name,
      treasury: settings.offices.treasury.name,
      mayor: settings.offices.mayor.name,
    },
  };
}

export const UNCONFIGURED_WORDING: LguWording = wordingOf(UNCONFIGURED);

/** An office's name after "at" or "contact": "the Office of …", "the Bureau of …". */
export function theOffice(name: string): string {
  return /^thes/i.test(name) ? name : `the ${name}`;
}

// ── Emails ─────────────────────────────────────────────────────────────────

/** What an email's header, button and footer carry. */
export interface EmailBrand {
  readonly systemName: string;
  readonly primary: string;
  readonly deep: string;
  /** "© 2026 Municipality of Castilla, Sorsogon." */
  readonly footer: string;
}

/** The year in the Philippines (UTC+8, no daylight saving). */
const philippineYear = (at: Date): number => new Date(at.getTime() + 8 * 3_600_000).getUTCFullYear();

export function emailBrandOf(settings: LguSettings, at: Date = new Date()): EmailBrand {
  const owner = settings.lgu === null
    ? settings.systemName
    : settings.lgu.province.name === ''
      ? settings.lgu.officialName
      : `${settings.lgu.officialName}, ${settings.lgu.province.name}`;
  return {
    systemName: settings.systemName,
    primary: settings.colours.primary,
    deep: settings.colours.deep,
    footer: `© ${philippineYear(at)} ${owner}.`,
  };
}

/** A brand-supplying function, for the mailers: what the settings say at the moment of sending. */
export type EmailBrandSource = () => Promise<EmailBrand>;

export const unconfiguredBrand: EmailBrandSource = () => Promise.resolve(emailBrandOf(UNCONFIGURED));
