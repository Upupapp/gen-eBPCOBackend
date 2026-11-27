import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The Philippine Standard Geographic Code (PSA): every region, province (and
 * Metro Manila district), city, municipality and barangay, as one compact
 * file — `data/psgc.json`, rebuilt by `npm run sync:psgc`.
 *
 * Read once per process, from the file beside this module rather than through
 * an `import`: typing a 1 MB literal would slow every compile, and the build
 * copies `data/` next to the compiled module (package.json `build`), so the
 * same relative path works from `src` under ts-node and jest and from `dist`
 * in the image.
 *
 * Pure lookups after the first read; nothing here touches the database.
 */

export type LguKind = 'city' | 'municipality';

export interface Region {
  readonly code: string;
  /** "Bicol Region", "NCR", "CAR" … as the PSA lists it. */
  readonly name: string;
  /** "Region V", "National Capital Region" … the PSA's second name for it. */
  readonly regionName: string;
}

export interface Province {
  readonly code: string;
  readonly name: string;
  readonly regionCode: string;
}

export interface Lgu {
  readonly code: string;
  readonly name: string;
  readonly kind: LguKind;
  /**
   * The province, or for Metro Manila the district; null for the two cities
   * the PSA places in no province (Cotabato City, Isabela City).
   */
  readonly provinceCode: string | null;
  readonly regionCode: string;
}

export interface Barangay {
  readonly code: string;
  readonly name: string;
}

interface CompactFile {
  readonly source: string;
  readonly retrieved: string;
  readonly regions: readonly (readonly [string, string, string])[];
  readonly provinces: readonly (readonly [string, string, string])[];
  readonly lgus: readonly (readonly [string, string, LguKind, string | false, string])[];
  readonly barangays: Readonly<Record<string, readonly (readonly [string, string])[]>>;
}

/**
 * A region's full and short names. The PSA gives every region two names, and
 * which one is the short one varies: "Bicol Region" / "Region V", but "NCR" /
 * "National Capital Region".
 */
export function regionNames(region: Region): { name: string; short: string } {
  return /^Region\b/.test(region.regionName)
    ? { name: region.name, short: region.regionName }
    : { name: region.regionName, short: region.name };
}

export const PSGC_FILE =join(__dirname, 'data', 'psgc.json');

const byName = <T extends { name: string }>(a: T, b: T): number => a.name.localeCompare(b.name, 'en');

/** The national list, indexed. One instance per process (`nationalList()`). */
export class NationalList {
  readonly source: string;
  readonly retrieved: string;
  private readonly regionList: readonly Region[];
  private readonly provinceList: readonly Province[];
  private readonly lguByCode = new Map<string, Lgu>();
  private readonly barangaysByLgu: Readonly<Record<string, readonly (readonly [string, string])[]>>;

  constructor(file: CompactFile) {
    this.source = file.source;
    this.retrieved = file.retrieved;
    this.regionList = file.regions.map(([code, name, regionName]) => ({ code, name, regionName }));
    this.provinceList = file.provinces
      .map(([code, name, regionCode]) => ({ code, name, regionCode }))
      .sort(byName);
    for (const [code, name, kind, provinceCode, regionCode] of file.lgus) {
      this.lguByCode.set(code, { code, name, kind, provinceCode: provinceCode === false ? null : provinceCode, regionCode });
    }
    this.barangaysByLgu = file.barangays;
  }

  regions(): readonly Region[] {
    return this.regionList;
  }

  region(code: string): Region | null {
    return this.regionList.find((region) => region.code === code) ?? null;
  }

  /** Every province and district, or those of one region; sorted by name. */
  provinces(regionCode?: string): readonly Province[] {
    return regionCode === undefined
      ? this.provinceList
      : this.provinceList.filter((province) => province.regionCode === regionCode);
  }

  province(code: string): Province | null {
    return this.provinceList.find((province) => province.code === code) ?? null;
  }

  /** The cities and municipalities of one province or district, or of all of them; sorted by name. */
  lgus(provinceCode?: string): readonly Lgu[] {
    const all = [...this.lguByCode.values()];
    return (provinceCode === undefined ? all : all.filter((lgu) => lgu.provinceCode === provinceCode)).sort(byName);
  }

  lgu(code: string): Lgu | null {
    return this.lguByCode.get(code) ?? null;
  }

  /** One city's or municipality's barangays, sorted by name; empty for an unknown code. */
  barangays(lguCode: string): readonly Barangay[] {
    return (this.barangaysByLgu[lguCode] ?? [])
      .map(([code, name]) => ({ code, name }))
      .sort(byName);
  }
}

let loaded: NationalList | null = null;

/** The national list, read from disk the first time it is asked for. */
export function nationalList(): NationalList {
  loaded ??= new NationalList(JSON.parse(readFileSync(PSGC_FILE, 'utf8')) as CompactFile);
  return loaded;
}
