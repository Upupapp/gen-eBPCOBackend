import type { SqlClient } from '../../../persistence/sql-client';
import { plural } from '../../../common/standards/plural';
import { barangayOfLocation, isTheLgu, matchBarangay } from '../../businesses/site-address';
import { NationalList, nationalList } from '../../places/national-list';
import { foldName } from '../domain/address';
import { identify } from '../domain/lgu';

/**
 * The part of the standards backfill (migration 081) that depends on the
 * tenant's own places, run once per tenant schema after its migrations
 * (scripts/migrate.ts) and safe to run again any number of times.
 *
 * A SQL migration cannot know a tenant's barangays: they are the configured
 * LGU's (lgu_settings.psgc_code) in the national list, which ships as data
 * beside the code, not in the database. So this reads that tenant's settings
 * and, from ITS list only:
 *
 * 1. fills an application's site barangay where its one-line location names
 *    one of the LGU's barangays for sure (`barangayOfLocation`: a
 *    "Barangay X"/"Brgy. X" part, or exactly one part that IS a barangay; a
 *    word inside a street never counts) -- the same rule a new filing uses;
 * 2. puts a delivery's barangay in the list's spelling when the delivery is
 *    in the LGU itself ("brgy. poblacion" -> "Poblacion");
 * 3. spells a business's city and province as the LGU's own when they are
 *    that name typed differently ("SAN JOSE" -> "San Jose").
 *
 * "In the LGU itself" is the write path's test (site-address.ts isTheLgu:
 * "Naga City" is the City of Naga), and here also the province must be the
 * LGU's or blank: a backfill changes only what it is sure of.
 *
 * Nothing is deleted or guessed: a row it cannot settle for sure stays as it
 * is, and the applications still without a site barangay are counted for an
 * officer (docs/BACKFILLS-081.md). Every write says in its WHERE clause what it
 * changes, so a second run changes nothing. A tenant with no LGU set up yet is
 * skipped (nothing to compare against) and its count still reported.
 */

export interface LguPlaceBackfill {
  /** False when the tenant has no LGU set up (or its code names none): nothing was changed. */
  readonly configured: boolean;
  readonly siteBarangaysFilled: number;
  /** Applications with a location and still no site barangay: for an officer to pick. */
  readonly siteBarangaysLeft: number;
  readonly deliveryBarangaysRespelled: number;
  readonly businessCitiesRespelled: number;
  readonly businessProvincesRespelled: number;
}

const LEFT_FOR_AN_OFFICER = `select count(*)::int as n from applications
  where site_barangay is null and location is not null and btrim(location) <> ''`;

/** `db`: a client scoped to ONE tenant's schema (pinnedToSchema), or the plain database before tenancy. */
export async function backfillLguPlaces(db: SqlClient, places: NationalList = nationalList()): Promise<LguPlaceBackfill> {
  return db.transaction(async (tx) => {
    const settings = await tx.query<{ psgc_code: string }>('select psgc_code from lgu_settings where id = 1');
    const lgu = settings.rows[0] === undefined ? null : identify(settings.rows[0].psgc_code, places);
    if (lgu === null) {
      const left = await tx.query<{ n: number }>(LEFT_FOR_AN_OFFICER);
      return {
        configured: false, siteBarangaysFilled: 0, siteBarangaysLeft: left.rows[0]?.n ?? 0,
        deliveryBarangaysRespelled: 0, businessCitiesRespelled: 0, businessProvincesRespelled: 0,
      };
    }
    const barangays = places.barangays(lgu.psgcCode).map((barangay) => barangay.name);
    const inTheLgu = (city: string | null, province: string | null): boolean =>
      isTheLgu(city, { city: lgu.name })
      && ((province ?? '').trim() === '' || foldName(province ?? '') === foldName(lgu.province.name));

    // ── 1. The site's barangay, from the location ─────────────────────────
    const unsited = await tx.query<{ id: string; location: string }>(
      `select id, location from applications
        where site_barangay is null and location is not null and btrim(location) <> ''`,
    );
    const sited = unsited.rows
      .map((row) => ({ id: row.id, barangay: barangayOfLocation(row.location, barangays) }))
      .filter((row): row is { id: string; barangay: string } => row.barangay !== null);
    const filled = sited.length === 0 ? 0 : (await tx.query(
      `update applications a set site_barangay = v.barangay
         from unnest($1::uuid[], $2::text[]) as v(id, barangay)
        where a.id = v.id and a.site_barangay is null`,
      [sited.map((row) => row.id), sited.map((row) => row.barangay)],
    )).rowCount;

    // ── 2. A delivery in the LGU: its barangay in the list's spelling ─────
    // permit_deliveries is keyed by its application (070).
    const deliveries = await tx.query<{ id: string; barangay: string; city: string; province: string | null }>(
      'select application_id as id, barangay, city, province from permit_deliveries',
    );
    const respelled = deliveries.rows
      .filter((row) => inTheLgu(row.city, row.province))
      .map((row) => ({ id: row.id, from: row.barangay, to: matchBarangay(barangays, row.barangay) }))
      .filter((row): row is { id: string; from: string; to: string } => row.to !== null && row.to !== row.from);
    const deliveryBarangaysRespelled = respelled.length === 0 ? 0 : (await tx.query(
      `update permit_deliveries d set barangay = v.barangay
         from unnest($1::uuid[], $2::text[], $3::text[]) as v(id, was, barangay)
        where d.application_id = v.id and d.barangay = v.was`,
      [respelled.map((row) => row.id), respelled.map((row) => row.from), respelled.map((row) => row.to)],
    )).rowCount;

    // ── 3. A business's city and province, spelled as the LGU's ──────────
    const businesses = await tx.query<{ id: string; city: string | null; province: string | null }>(
      'select id, city, province from businesses',
    );
    type BusinessPlace = (typeof businesses.rows)[number];
    const respell = async (column: 'city' | 'province', name: string, isIt: (row: BusinessPlace) => boolean): Promise<number> => {
      if (name === '') return 0;
      const ids = businesses.rows
        .filter((row) => row[column] !== null && row[column] !== name && isIt(row))
        .map((row) => row.id);
      if (ids.length === 0) return 0;
      return (await tx.query(
        `update businesses set ${column} = $2 where id = any($1::uuid[]) and ${column} is distinct from $2`,
        [ids, name],
      )).rowCount;
    };
    const businessCitiesRespelled = await respell('city', lgu.name, (row) => inTheLgu(row.city, row.province));
    const businessProvincesRespelled = await respell('province', lgu.province.name,
      (row) => foldName(row.province ?? '') === foldName(lgu.province.name));

    const left = await tx.query<{ n: number }>(LEFT_FOR_AN_OFFICER);
    return {
      configured: true,
      siteBarangaysFilled: filled,
      siteBarangaysLeft: left.rows[0]?.n ?? 0,
      deliveryBarangaysRespelled,
      businessCitiesRespelled,
      businessProvincesRespelled,
    };
  });
}

/** One line for the migrate script's output. */
export function describeLguPlaceBackfill(result: LguPlaceBackfill): string {
  if (!result.configured) {
    return `places: no LGU set up, skipped; ${plural(result.siteBarangaysLeft, 'application')} without a site barangay`;
  }
  return `places: ${plural(result.siteBarangaysFilled, 'site barangay')} filled, ${result.siteBarangaysLeft} left for `
    + `an officer; ${plural(result.deliveryBarangaysRespelled, 'delivery barangay')}, `
    + `${plural(result.businessCitiesRespelled, 'city', 'cities')} and `
    + `${plural(result.businessProvincesRespelled, 'province')} respelled`;
}
