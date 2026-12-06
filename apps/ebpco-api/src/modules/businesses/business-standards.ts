import { z } from 'zod';

import { identifierKey } from '../../common/standards/identifier';
import { collapsedText, foldText } from '../../common/standards/text';
import type { SqlClient } from '../../persistence/sql-client';
import type { ConfiguredLgu } from '../lgu-settings/domain/lgu';

/**
 * A business's own details, one way on every path (standards round,
 * 6 Dec 2026): citizen registration and edit, staff registration and edit,
 * walk-in filing, the records import.
 *
 * - Name and street: trimmed, inner spaces collapsed, casing as typed (ED-08).
 * - City and province: always the configured LGU's own name and province --
 *   the barangay is one of that LGU's -- whatever a client sends in those two
 *   fields (ED-13).
 * - Registration number: compared on its key (letters and digits, upper
 *   case); one already on record for a business that is not archived is
 *   refused, so the same DTI/SEC/CDA number is not registered twice (ED-29).
 * - The same owner registering the same folded name again is WARNED, not
 *   refused (ED-08): two branches may share a name.
 */

export const businessNameField = collapsedText(1, 200);
export const businessStreetField = collapsedText(1, 200);
/** Accepted for older clients and ignored: a business in the LGU is in the LGU and its province. */
export const fixedCityField = z.string().max(120).optional();
export const fixedProvinceField = z.string().max(120).optional();

/** The city and province every business is stored with: the configured LGU's own. */
export function fixedPlace(settings: Pick<ConfiguredLgu, 'lgu'>): { city: string; province: string } {
  return { city: settings.lgu.name, province: settings.lgu.province.name };
}

export interface RegistrationHolder {
  readonly businessId: string;
  readonly businessName: string;
  readonly sameOwner: boolean;
}

/** A business (not archived) already holding this registration number by key, or null. */
export async function registrationOnRecord(
  db: Pick<SqlClient, 'query'>,
  registrationNumber: string | null | undefined,
  options: { ownerApplicantId: string; exceptBusinessId?: string | null },
): Promise<RegistrationHolder | null> {
  const key = identifierKey(registrationNumber);
  if (key === null) return null;
  const { rows } = await db.query<{ id: string; name: string; owner_applicant_id: string }>(
    `select id, name, owner_applicant_id from businesses
      where registration_number_key = $1 and archived_at is null
        and ($2::uuid is null or id <> $2::uuid)
      order by created_at limit 1`,
    [key, options.exceptBusinessId ?? null],
  );
  const row = rows[0];
  return row === undefined ? null : {
    businessId: row.id, businessName: row.name, sameOwner: row.owner_applicant_id === options.ownerApplicantId,
  };
}

/**
 * The 409 detail for a registration number already on record. Citizens are
 * pointed at My Businesses (`office`: the OBO's name from the settings);
 * staff at the business itself (any owner's: the office may open it), whose
 * id also rides on the problem as `businessId`.
 */
export function registrationTakenDetail(
  holder: RegistrationHolder, audience: 'citizen' | 'staff' = 'citizen', office = 'Office of the Building Official',
): string {
  if (audience === 'staff') {
    return `This registration number is already on record for "${holder.businessName}". Open that business instead.`;
  }
  return holder.sameOwner
    ? 'You already registered a business with this registration number. Open it from My Businesses instead.'
    : 'This registration number is already on record for another business. If the business is yours, ask the '
      + `${office}, or claim it under Records before eBPCO.`;
}

/** Problem extension members on a staff 409: the business already holding the number. */
export function registrationTakenExtensions(holder: RegistrationHolder): Readonly<Record<string, unknown>> {
  return { reason: 'registration-taken', businessId: holder.businessId, businessName: holder.businessName };
}

export interface BusinessWarning {
  readonly code: 'same-name';
  readonly message: string;
  readonly businessId: string;
}

/** A warning when the same owner already has a business with the same folded name (not archived). */
export async function sameNameWarnings(
  db: Pick<SqlClient, 'query'>,
  options: { ownerApplicantId: string; name: string; exceptBusinessId?: string | null },
): Promise<BusinessWarning[]> {
  const folded = foldText(options.name);
  if (folded === '') return [];
  const { rows } = await db.query<{ id: string; name: string }>(
    `select id, name from businesses
      where owner_applicant_id = $1 and archived_at is null and ($2::uuid is null or id <> $2::uuid)`,
    [options.ownerApplicantId, options.exceptBusinessId ?? null],
  );
  return rows
    .filter((row) => foldText(row.name) === folded)
    .map((row) => ({
      code: 'same-name' as const,
      businessId: row.id,
      message: `This owner already has a business named "${row.name}". Check that it is not the same business.`,
    }));
}
