import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import {
  businessNameField, businessStreetField, fixedCityField, fixedPlace, fixedProvinceField,
  registrationOnRecord, registrationTakenDetail, sameNameWarnings,
} from './business-standards';
import { identifierKey } from '../../common/standards/identifier';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../common/problem/problem';
import { SQL_CLIENT } from '../../persistence/persistence.module';
import { SqlClient } from '../../persistence/sql-client';
import { RequireScopes } from '../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../identity/transport/guards/authentication.guard';
import { IN_PROGRESS_STATUSES } from './in-progress-statuses';
import { LguSettingsService } from '../lgu-settings/application/lgu-settings.service';
import { wordingOf } from '../lgu-settings/domain/lgu';
import { BUSINESS_CATEGORIES } from './business-categories';
import { filedUnder, registrationDateField, registrationNumberField } from './registration-number';

/**
 * The businesses an applicant has registered with the LGU.
 *
 * A thin surface over two queries, deliberately without a service. There is no
 * rule here beyond "yours, and validly shaped" — inventing a service whose only
 * method wraps an INSERT adds a layer without adding a decision, and the layer
 * would then be the place someone puts the rule that should have been a
 * constraint.
 */

/**
 * `.strict()` throughout.
 *
 * Zod strips unknown keys by default, so an `ownerApplicantId` in the body
 * would be silently ignored. That is safe — the owner comes from the token —
 * and it is not honest: a client sending it has been given no reason to think
 * it was not honoured, and would believe it had registered a business in
 * someone else's name.
 */
// Standards round (6 Dec 2026): name and street trimmed and spaces
// collapsed, city/province always the configured LGU's own (`business-standards.ts`).
const businessShape = z.object({
  name: businessNameField,
  category: z.enum(BUSINESS_CATEGORIES),
  street: businessStreetField,
  // One of the configured LGU's barangays, checked after parsing
  // (LguSettingsService.withBarangay) and stored as the PSGC spells it.
  barangay: z.string().trim().min(1).max(120),
  city: fixedCityField,
  province: fixedProvinceField,
  registrationNumber: registrationNumberField,
  dateRegistered: registrationDateField,
}).strict();

/**
 * What an owner may correct about a business already on file.
 *
 * `status` is not a free-text field here at all — see `deactivate`/
 * `reactivate` below for why that is its own action rather than a value this
 * endpoint accepts.
 *
 * `registrationNumber` and `dateRegistered` are the government's record of
 * the business, but they are what the OWNER typed, and a typo used to be
 * permanent (QA finding TC-24, 2026-10-03). The owner may correct them until
 * an application under the business reaches the office; after that the
 * office relies on them, and the office corrects them
 * (`staff-businesses.controller.ts`, with a reason on the record).
 */
const businessUpdateShape = z.object({
  name: businessNameField,
  category: z.enum(BUSINESS_CATEGORIES),
  street: businessStreetField,
  // One of the configured LGU's barangays, checked after parsing
  // (LguSettingsService.withBarangay) and stored as the PSGC spells it.
  barangay: z.string().trim().min(1).max(120),
  city: fixedCityField,
  province: fixedProvinceField,
  registrationNumber: registrationNumberField.optional(),
  dateRegistered: registrationDateField.optional(),
}).strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw ProblemException.validation(
      result.error.issues.map((issue) => ({ pointer: `/${issue.path.join('/')}`, message: issue.message })),
    );
  }
  return result.data;
}

const SELECT = `
  select b.id, b.name, b.category, b.street, b.barangay, b.city, b.province,
         b.registration_number, to_char(b.date_registered, 'YYYY-MM-DD') as date_registered, b.status,
         (b.import_id is not null) as imported
    from businesses b
    join applicants ap on ap.id = b.owner_applicant_id
`;

function onTheWire(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    street: row.street,
    barangay: row.barangay,
    city: row.city,
    province: row.province,
    registrationNumber: row.registration_number,
    dateRegistered: row.date_registered,
    status: row.status,
    // Migration 069: from the LGU's registry before eBPCO, matched to
    // this citizen by an officer -- shown with an "Issued before eBPCO" mark.
    importedBeforeEbpco: row.imported === true,
  };
}

@Controller('businesses')
export class BusinessesController {
  constructor(
    @Inject(SQL_CLIENT) private readonly db: SqlClient,
    private readonly lgu: LguSettingsService,
  ) {}

  @Get()
  @RequireScopes('profile:read')
  async list(@Req() request: AuthenticatedRequest): Promise<Record<string, unknown>> {
    const accountId = accountOf(request);
    const result = await this.db.query<Record<string, never>>(
      `${SELECT} where ap.account_id = $1 order by b.name`,
      [accountId],
    );
    return { data: (result.rows as unknown as Record<string, unknown>[]).map(onTheWire) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('profile:write')
  async create(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const accountId = accountOf(request);
    const input = await this.lgu.withBarangay(parse(businessShape, body));
    // ED-13: the city and province are the configured LGU's own, whatever was sent.
    const place = fixedPlace(await this.lgu.configured());

    const applicant = await this.db.query<{ id: string }>(
      'select id from applicants where account_id = $1', [accountId],
    );
    const applicantId = applicant.rows[0]?.id;
    if (applicantId === undefined) {
      throw new ProblemException(
        ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY,
        'This account has no applicant profile. Complete your profile before registering a business.',
      );
    }

    // ED-29: the same registration number (compared by key) is not
    // registered twice. ED-08: the same owner and the same name is a warning.
    const holder = await registrationOnRecord(this.db, input.registrationNumber, { ownerApplicantId: applicantId });
    if (holder !== null) {
      throw new ProblemException(
        ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT,
        registrationTakenDetail(holder, 'citizen', wordingOf(await this.lgu.current()).office.obo),
      );
    }
    const warnings = await sameNameWarnings(this.db, { ownerApplicantId: applicantId, name: input.name });

    // The owner comes from the token, never from the body. A `ownerApplicantId`
    // field would be an endpoint for registering a business in someone else's
    // name.
    const inserted = await this.db.query<Record<string, never>>(
      `insert into businesses (owner_applicant_id, name, category, street, barangay, city,
                               province, registration_number, date_registered)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       returning id, name, category, street, barangay, city, province,
                 registration_number, to_char(date_registered, 'YYYY-MM-DD') as date_registered, status`,
      [
        applicantId, input.name, input.category, input.street, input.barangay,
        place.city, place.province, input.registrationNumber, input.dateRegistered,
      ],
    );

    return { ...onTheWire((inserted.rows as unknown as Record<string, unknown>[])[0] ?? {}), warnings };
  }

  /**
   * Correcting a business's own details — never who owns it, never its
   * government-assigned registration facts. 404, not 403, for a business
   * that exists but belongs to someone else: same reasoning as every other
   * owned-resource lookup in this API (see `documents`' own contentUrl) —
   * confirming it exists at all is itself a disclosure.
   */
  @Patch(':businessId')
  @RequireScopes('profile:write')
  async update(
    @Req() request: AuthenticatedRequest,
    @Param('businessId') businessId: string,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const accountId = accountOf(request);
    const input = await this.lgu.withBarangay(parse(businessUpdateShape, body));
    const place = fixedPlace(await this.lgu.configured());

    const owned = await this.db.query<{ id: string; owner_applicant_id: string }>(
      `select b.id, b.owner_applicant_id from businesses b
         join applicants ap on ap.id = b.owner_applicant_id
        where b.id = $1 and ap.account_id = $2`,
      [businessId, accountId],
    );
    if (owned.rows[0] === undefined) throw ProblemException.notFound('No such business.');
    const ownerApplicantId = owned.rows[0].owner_applicant_id;
    if (input.registrationNumber !== undefined) {
      const holder = await registrationOnRecord(this.db, input.registrationNumber,
        { ownerApplicantId, exceptBusinessId: businessId });
      if (holder !== null) {
        throw new ProblemException(
          ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT,
          registrationTakenDetail(holder, 'citizen', wordingOf(await this.lgu.current()).office.obo),
        );
      }
    }

    const correctsRegistration = input.registrationNumber !== undefined || input.dateRegistered !== undefined;
    if (correctsRegistration) {
      const current = await this.db.query<{ registration_number: string; date_registered: string }>(
        `select registration_number, to_char(date_registered, 'YYYY-MM-DD') as date_registered
           from businesses where id = $1`, [businessId],
      );
      const changes = (input.registrationNumber !== undefined
          && identifierKey(input.registrationNumber) !== identifierKey(current.rows[0]?.registration_number))
        || (input.dateRegistered !== undefined && input.dateRegistered !== current.rows[0]?.date_registered);
      if (changes && await filedUnder(this.db, businessId)) {
        const lgu = wordingOf(await this.lgu.current());
        throw new ProblemException(
          ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT,
          `An application under this business has already been filed, so ${lgu.theLgu} now relies on its `
            + `registration number and date. Ask the ${lgu.office.obo} to correct them.`,
        );
      }
    }

    const updated = await this.db.query<Record<string, never>>(
      `update businesses
          set name = $2, category = $3, street = $4, barangay = $5, city = $6, province = $7,
              registration_number = coalesce($8, registration_number),
              date_registered = coalesce($9::date, date_registered),
              updated_at = now()
        where id = $1
        returning id, name, category, street, barangay, city, province,
                  registration_number, to_char(date_registered, 'YYYY-MM-DD') as date_registered, status`,
      [businessId, input.name, input.category, input.street, input.barangay, place.city, place.province,
       input.registrationNumber ?? null, input.dateRegistered ?? null],
    );
    const warnings = await sameNameWarnings(this.db, { ownerApplicantId, name: input.name, exceptBusinessId: businessId });

    return { ...onTheWire((updated.rows as unknown as Record<string, unknown>[])[0] ?? {}), warnings };
  }

  /**
   * Marks a business Inactive rather than deleting the row.
   *
   * `applications.business_id` is `on delete restrict` (migration 003) — a
   * business with ANY application ever filed against it, in any state, can
   * never be hard-deleted at all; Postgres refuses. `status` has existed on
   * this table since that same migration for exactly this reason and had
   * never been written by anything until now. Refused while an application
   * against this business is still in progress (mirrors decision E-4's own
   * boundary for cancelling an application): deactivating a business the
   * LGU is actively processing paperwork for is confusing to both sides,
   * and the applicant can always deactivate once that application reaches
   * a terminal state, or withdraw it first.
   */
  @Post(':businessId/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('profile:write')
  async deactivate(
    @Req() request: AuthenticatedRequest,
    @Param('businessId') businessId: string,
  ): Promise<Record<string, unknown>> {
    return this.setStatus(request, businessId, 'Inactive');
  }

  /** The reverse of `deactivate` — a business the owner marked Inactive by mistake, or has resumed operating, is not stuck that way. */
  @Post(':businessId/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('profile:write')
  async reactivate(
    @Req() request: AuthenticatedRequest,
    @Param('businessId') businessId: string,
  ): Promise<Record<string, unknown>> {
    return this.setStatus(request, businessId, 'Active');
  }

  private async setStatus(
    request: AuthenticatedRequest, businessId: string, status: 'Active' | 'Inactive',
  ): Promise<Record<string, unknown>> {
    const accountId = accountOf(request);

    const owned = await this.db.query<{ id: string }>(
      `select b.id from businesses b
         join applicants ap on ap.id = b.owner_applicant_id
        where b.id = $1 and ap.account_id = $2`,
      [businessId, accountId],
    );
    if (owned.rows[0] === undefined) throw ProblemException.notFound('No such business.');

    if (status === 'Inactive') {
      const inProgress = await this.db.query<{ id: string }>(
        `select id from applications where business_id = $1 and lifecycle_status = any($2)`,
        [businessId, IN_PROGRESS_STATUSES],
      );
      if (inProgress.rows[0] !== undefined) {
        throw new ProblemException(
          ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY,
          'This business has an application still in progress. Deactivate once it is decided, or withdraw it first.',
        );
      }
    }

    const updated = await this.db.query<Record<string, never>>(
      `update businesses
          set status = $2, updated_at = now()
        where id = $1
        returning id, name, category, street, barangay, city, province,
                  registration_number, to_char(date_registered, 'YYYY-MM-DD') as date_registered, status`,
      [businessId, status],
    );

    return onTheWire((updated.rows as unknown as Record<string, unknown>[])[0] ?? {});
  }
}

function accountOf(request: AuthenticatedRequest): string {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  return claims.sub;
}
