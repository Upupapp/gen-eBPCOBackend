import { z } from 'zod';

import { ProblemException } from '../../common/problem/problem';
import { collapseText, foldText, textOrNull } from '../../common/standards/text';
import type { LguSettingsService } from '../lgu-settings/application/lgu-settings.service';
import { canonicalName } from '../lgu-settings/domain/address';
import type { LguSettings } from '../lgu-settings/domain/lgu';

/**
 * Addresses in the configured LGU, one way (standards round, 6 Dec 2026;
 * ED-12, ED-15).
 *
 * A site (where the building is) is one of THIS LGU's barangays plus a
 * street/purok text; the one-line location is built from those by
 * `siteLocation`, never typed. "Brgy. X" in lists and running text,
 * "Barangay X" on papers (`barangayLabel`).
 *
 * The barangay list is the tenant's own: the configured LGU's barangays from
 * the national list (LguSettings.barangays), compared the way every address
 * check compares them (lgu-settings/domain/address.ts) and kept in the PSGC
 * spelling. Nothing here names an LGU.
 */

/** The places a site is in: the configured LGU's barangays, its name and province ('' before setup). */
export interface SitePlaces {
  readonly barangays: readonly string[];
  readonly city: string;
  readonly province: string;
}

/** The site places of the settings in force (an empty list before an LGU is set). */
export function sitePlacesOf(settings: Pick<LguSettings, 'barangays' | 'lgu'>): SitePlaces {
  return {
    barangays: settings.barangays,
    city: settings.lgu?.name ?? '',
    province: settings.lgu?.province.name ?? '',
  };
}

/**
 * The tenant's site places. `required`: the caller has a barangay to check,
 * so an LGU that is not set up yet is the 409 every address write answers.
 */
export async function sitePlaces(lgu: LguSettingsService, required = false): Promise<SitePlaces> {
  return sitePlacesOf(required ? await lgu.configured() : await lgu.current());
}

const MARKER = /^(?:barangay|brgy|bgy|brg)\.?\s+(.+)$/iu;

/**
 * The list's spelling of a barangay typed in any case, with or without
 * "Brgy."/"Barangay"/"Bgy."; null when it is not one of the LGU's.
 */
export function matchBarangay(barangays: readonly string[], value: string | null | undefined): string | null {
  const text = collapseText(value);
  if (text === '') return null;
  const marked = MARKER.exec(text);
  return (marked ? canonicalName(barangays, marked[1]!) : null) ?? canonicalName(barangays, text);
}

/**
 * The barangay a one-line location names, or null when it cannot be told for
 * sure (the backfill and the import use this; an officer picks the rest).
 * Sure means: a "Barangay X"/"Brgy. X" marker naming one of the LGU's
 * barangays, or exactly one comma-separated part that IS a barangay name.
 * Never a word inside a street name ("Rizal St." is not Barangay Rizal).
 */
export function barangayOfLocation(location: string | null | undefined, barangays: readonly string[]): string | null {
  if (barangays.length === 0) return null;
  const parts = (location ?? '').split(',').map((part) => collapseText(part)).filter((part) => part !== '');
  const marked = new Set<string>();
  const exact = new Set<string>();
  for (const part of parts) {
    const marker = MARKER.exec(part);
    if (marker) {
      const name = canonicalName(barangays, marker[1]!);
      if (name !== null) marked.add(name);
    }
    const name = canonicalName(barangays, part);
    if (name !== null) exact.add(name);
  }
  if (marked.size === 1) return [...marked][0]!;
  if (marked.size === 0 && exact.size === 1) return [...exact][0]!;
  return null;
}

/**
 * Whether a typed city is the LGU itself: its name in any case, spacing or
 * punctuation, with or without "Municipality of"/"City of" or a trailing
 * "City" ("Naga City" is the City of Naga). False when no LGU is set up.
 */
export function isTheLgu(city: string | null | undefined, places: Pick<SitePlaces, 'city'> | undefined): boolean {
  if (places === undefined || places.city === '') return false;
  const bare = (value: string): string => foldText(value).replace(/^(municipalityof|cityof)/u, '').replace(/city$/u, '');
  return bare(city ?? '') === bare(places.city);
}

/**
 * A barangay the national list already spells with the word ("Barangay 1
 * (Pob.)", "Poblacion Barangay I", "Bgy. 10 - Cabugao"): printed as the list
 * spells it, never "Barangay Barangay 1 (Pob.)". The same test as
 * permit_owner() in migration 082.
 */
const NAMED_WITH_THE_WORD = /(?:^|\s)barangay(?:\s|$)|^(?:brgy|bgy|brg)\.?\s/iu;

/** "Brgy. X" (lists, running text) or "Barangay X" (papers); a name that already says so, as it is. */
export function barangayLabel(barangay: string, on: 'screen' | 'paper' = 'screen'): string {
  if (NAMED_WITH_THE_WORD.test(barangay)) return barangay;
  return `${on === 'paper' ? 'Barangay' : 'Brgy.'} ${barangay}`;
}

/**
 * The one-line site location: "street, Barangay X, <LGU>, <province>",
 * skipping a blank part. The paper form, because applications.location is
 * printed on the permit.
 */
export function siteLocation(street: string | null | undefined, barangay: string, places: SitePlaces): string {
  return [collapseText(street), barangayLabel(barangay, 'paper'), places.city, places.province]
    .filter((part) => part !== '')
    .join(', ');
}

/** The refusal for a barangay that is not one of the LGU's. */
export function barangayMessage(places: SitePlaces): string {
  return places.city === '' ? 'Pick a barangay from the list.' : `Pick a barangay of ${places.city} from the list.`;
}

/**
 * A site barangay as a client sends it: any text (checked against the LGU's
 * list by `resolveSite`, which knows the tenant); "" or null clears it.
 */
export const siteBarangayField = z.string().max(120);

export interface ResolvedSite {
  readonly location: string | null;
  readonly siteBarangay: string | null;
  readonly siteStreet: string | null;
}

interface SiteInput {
  readonly location?: string | null | undefined;
  readonly siteBarangay?: string | null | undefined;
  readonly siteStreet?: string | null | undefined;
}

/** True when the body names a site barangay to check (so the LGU must be set up). */
export function namesSiteBarangay(input: SiteInput): boolean {
  return collapseText(input.siteBarangay) !== '';
}

/**
 * An application's site from what a client sent. A site barangay (one of the
 * LGU's, else a 400 validation problem at `pointerPrefix`/siteBarangay) and
 * street/purok text build the location with `siteLocation`; a client that
 * still sends only the one-line location keeps it (trimmed), and its barangay
 * is filled only when the text names one for sure (`barangayOfLocation`).
 */
export function resolveSite(input: SiteInput, places: SitePlaces, pointerPrefix = ''): ResolvedSite {
  if (namesSiteBarangay(input)) {
    const barangay = matchBarangay(places.barangays, input.siteBarangay);
    if (barangay === null) {
      throw ProblemException.validation([{ pointer: `${pointerPrefix}/siteBarangay`, message: barangayMessage(places) }]);
    }
    const street = textOrNull(input.siteStreet);
    return { location: siteLocation(street, barangay, places), siteBarangay: barangay, siteStreet: street };
  }
  const location = textOrNull(input.location);
  return { location, siteBarangay: barangayOfLocation(location, places.barangays), siteStreet: null };
}

/** The three site fields of a new application from a request body. */
export function siteOf(input: SiteInput, places: SitePlaces, pointerPrefix = ''): ResolvedSite {
  return { ...resolveSite(input, places, pointerPrefix) };
}

/**
 * The site fields of an edit: none when the body names none of the three,
 * else all three together (so `location`, `site_barangay` and `site_street`
 * never disagree).
 */
export function sitePatchOf(
  input: SiteInput, places: SitePlaces, pointerPrefix = '',
): { location?: string | null; siteBarangay?: string | null; siteStreet?: string | null } {
  if (input.location === undefined && input.siteBarangay === undefined && input.siteStreet === undefined) return {};
  return { ...resolveSite(input, places, pointerPrefix) };
}

/** The site places a body needs: the LGU must be set up only when it names a site barangay. */
export function sitePlacesFor(lgu: LguSettingsService, input: SiteInput): Promise<SitePlaces> {
  return sitePlaces(lgu, namesSiteBarangay(input));
}
