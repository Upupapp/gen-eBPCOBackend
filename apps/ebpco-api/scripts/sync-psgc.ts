import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Rebuilds the national list (src/modules/places/data/psgc.json) from the
 * Philippine Standard Geographic Code, through the psgc.gitlab.io mirror of
 * the PSA's publication:
 *
 *   npm run sync:psgc            rewrites the file in place
 *   npm run sync:psgc -- <out>   writes somewhere else, to compare first
 *
 * Review the diff and commit it (docs/LGU-SETTINGS.md, "The national list").
 * A barangay renamed in a newer release changes what the API accepts; names
 * already on records are left as they were.
 *
 * The shape is compact on purpose -- arrays, not objects -- because the API
 * reads it once at start and it ships in the image:
 *
 *   regions:   [code, name, regionName]
 *   provinces: [code, name, regionCode]       (Metro Manila's districts included)
 *   lgus:      [code, name, 'city' | 'municipality', provinceOrDistrictCode, regionCode]
 *   barangays: { lguCode: [[code, name], ...] }
 *
 * A barangay belongs to its municipality, or its city, or -- for Manila's
 * sub-municipalities (Tondo, Sampaloc …) -- the city the sub-municipality is
 * part of. Everything is sorted by name except the regions, which keep the
 * PSA's order.
 */

const API = 'https://psgc.gitlab.io/api';
const SOURCE = 'Philippine Standard Geographic Code (PSGC), Philippine Statistics Authority, via the psgc.gitlab.io mirror';
const TARGET = resolve(__dirname, '../src/modules/places/data/psgc.json');

type Code = string | false | null | undefined;

interface Region { code: string; name: string; regionName: string }
interface Province { code: string; name: string; regionCode: string }
interface District { code: string; name: string; regionCode: string }
interface CityOrMunicipality {
  code: string; name: string; isCity: boolean; isMunicipality: boolean;
  provinceCode: Code; districtCode: Code; regionCode: string;
}
interface SubMunicipality { code: string; name: string; cityCode?: Code; districtCode: Code; regionCode: string }
interface Barangay {
  code: string; name: string;
  municipalityCode: Code; cityCode: Code; subMunicipalityCode: Code;
}

async function fetchList<T>(name: string): Promise<T[]> {
  const response = await fetch(`${API}/${name}.json`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${API}/${name}.json answered ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body) || body.length === 0) throw new Error(`${API}/${name}.json is not a non-empty list`);
  return body as T[];
}

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, 'en');
const code = (value: Code): string | null => (typeof value === 'string' && value !== '' ? value : null);

async function main(): Promise<number> {
  const out = process.argv[2] === undefined ? TARGET : resolve(process.cwd(), process.argv[2]);

  const [regions, provinces, districts, lgus, subs, barangays] = await Promise.all([
    fetchList<Region>('regions'),
    fetchList<Province>('provinces'),
    fetchList<District>('districts'),
    fetchList<CityOrMunicipality>('cities-municipalities'),
    fetchList<SubMunicipality>('sub-municipalities'),
    fetchList<Barangay>('barangays'),
  ]);

  // Manila's sub-municipalities name no city of their own; each lies in a
  // district that holds exactly one city, which is the one they are part of.
  const cityOfDistrict = new Map<string, string>();
  for (const lgu of lgus) {
    const district = code(lgu.districtCode);
    if (district !== null && lgu.isCity) cityOfDistrict.set(district, lgu.code);
  }
  const cityOfSub = new Map<string, string>();
  for (const sub of subs) {
    const city = code(sub.cityCode) ?? cityOfDistrict.get(code(sub.districtCode) ?? '') ?? null;
    if (city === null) throw new Error(`sub-municipality ${sub.code} (${sub.name}) belongs to no city`);
    cityOfSub.set(sub.code, city);
  }

  const lguCodes = new Set(lgus.map((lgu) => lgu.code));
  const byLgu: Record<string, { code: string; name: string }[]> = {};
  for (const barangay of barangays) {
    const sub = code(barangay.subMunicipalityCode);
    const owner = code(barangay.municipalityCode) ?? code(barangay.cityCode) ?? (sub === null ? null : cityOfSub.get(sub) ?? null);
    if (owner === null || !lguCodes.has(owner)) {
      throw new Error(`barangay ${barangay.code} (${barangay.name}) belongs to no city or municipality`);
    }
    (byLgu[owner] ??= []).push({ code: barangay.code, name: barangay.name });
  }

  const document = {
    source: SOURCE,
    retrieved: new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10),
    regions: [...regions].sort((a, b) => a.code.localeCompare(b.code)).map((r) => [r.code, r.name, r.regionName]),
    provinces: [...provinces, ...districts].sort(byName).map((p) => [p.code, p.name, p.regionCode]),
    lgus: [...lgus].sort(byName).map((lgu) => {
      // false, as the PSA has it, for the two cities in no province (Cotabato, Isabela).
      const parent = code(lgu.provinceCode) ?? code(lgu.districtCode) ?? false;
      return [lgu.code, lgu.name, lgu.isCity ? 'city' : 'municipality', parent, lgu.regionCode];
    }),
    // Keyed by code, in code order (JSON.parse hoists the codes without a
    // leading zero, so the order on disk is only ever a matter of diff noise).
    barangays: Object.fromEntries(Object.keys(byLgu).sort().map((lgu) => [
      lgu, byLgu[lgu]!.sort(byName).map((b) => [b.code, b.name]),
    ])),
  };

  const missing = lgus.filter((lgu) => byLgu[lgu.code] === undefined);
  if (missing.length > 0) {
    throw new Error(`no barangays for ${missing.map((lgu) => `${lgu.code} ${lgu.name}`).join(', ')}`);
  }

  const text = JSON.stringify(document);
  const before = (() => { try { return readFileSync(out, 'utf8'); } catch { return null; } })();
  writeFileSync(out, text, 'utf8');
  process.stdout.write(`${out}: ${document.regions.length} regions, ${document.provinces.length} provinces and districts, `
    + `${document.lgus.length} cities and municipalities, ${barangays.length} barangays`
    + `${before === null ? '' : before === text ? ' (unchanged)' : ' (changed: review the diff)'}.\n`);
  return 0;
}

main().then((exit) => process.exit(exit), (error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
