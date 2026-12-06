import { SqlClient } from '../../../persistence/sql-client';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { wordingOf } from '../../lgu-settings/domain/lgu';
import { displayName, displayNameSql } from '../../../common/standards/person-name';
import { identifierKey } from '../../../common/standards/identifier';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../domain/application';
import { MatchStrength, PersonFacts, compare, surnameKey } from '../domain/name-key';

/**
 * Records before eBPCO, matched to the people they belong to (migration 069).
 *
 * An import gives every record to a record holder: the person the register
 * names, with no account. This service suggests which citizen a holder may be,
 * and moves records from holder to citizen when an OFFICER says so -- never on
 * its own. A wrong link would show one person another's permits; a missed one
 * only means the citizen asks (a claim) or the officer finds it later, so the
 * suggestions lean towards missing.
 *
 * A linked record keeps `record_holder_id`, so a link made in error is undone
 * record for record.
 */

export interface EarlierPermit {
  readonly id: string;
  readonly referenceNumber: string;
  readonly permitType: string;
  readonly permitNumber: string;
  readonly dateIssued: string;
  readonly validUntil: string | null;
  readonly location: string | null;
  readonly scopeOfWork: string | null;
  readonly businessName: string | null;
  /** The business it was issued for, when the citizen holds it in eBPCO (for a renewal filed for it). */
  readonly businessId: string | null;
  readonly issuedBy: string | null;
  readonly registerRef: string | null;
  /** The register's person the record came with (staff views; left off the citizen's own list). */
  readonly holderId?: string;
}

export interface EarlierBusiness {
  readonly id: string;
  readonly name: string;
  readonly registrationNumber: string;
  readonly dateRegistered: string;
  readonly barangay: string;
  readonly status: string;
  readonly holderId?: string;
}

export interface HolderView {
  readonly id: string;
  readonly name: string;
  readonly barangay: string | null;
  readonly birthDate: string | null;
  readonly mobile: string | null;
  readonly email: string | null;
  readonly importRef: string | null;
}

export interface Suggestion {
  readonly holder: HolderView;
  readonly strength: MatchStrength;
  readonly reasons: readonly string[];
  readonly permits: readonly EarlierPermit[];
  readonly businesses: readonly EarlierBusiness[];
}

export interface ClaimView {
  readonly id: string;
  readonly permitNumber: string;
  readonly dateIssued: string | null;
  readonly orNumber: string | null;
  readonly status: 'pending' | 'confirmed' | 'rejected';
  readonly note: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface StaffClaimView extends ClaimView {
  readonly citizen: { readonly accountId: string; readonly applicantId: string; readonly name: string; readonly verification: string };
  /** The imported permit the claim names, when its number is on file; null when nothing matches. */
  readonly record: (EarlierPermit & {
    readonly holder: HolderView;
    readonly linkedToSomeoneElse: boolean;
    readonly agrees: { readonly dateIssued: boolean | null; readonly orNumber: boolean | null };
    readonly match: { readonly strength: MatchStrength; readonly reasons: readonly string[] } | null;
  }) | null;
}

export type RecordHolderRefusal = {
  readonly ok: false;
  readonly reason: 'not-found' | 'not-a-citizen' | 'nothing-to-link' | 'in-use' | 'decided' | 'no-record' | 'invalid' | 'too-many';
  readonly detail: string;
};

const PERMIT_SQL = `
  select a.id, a.reference_number, a.permit_type, g.permit_number,
         to_char(g.issued_date at time zone 'Asia/Manila', 'YYYY-MM-DD') as date_issued,
         to_char(g.expires_on, 'YYYY-MM-DD') as valid_until, a.location, g.scope,
         coalesce(b.name, a.form->'imported'->>'businessName') as business_name,
         g.approving_official, a.source_ref, a.record_holder_id, a.business_id
    from applications a
    join generated_permits g on g.application_id = a.id
    left join businesses b on b.id = a.business_id`;

interface PermitRow {
  id: string; reference_number: string; permit_type: string; permit_number: string; date_issued: string;
  valid_until: string | null; location: string | null; scope: string | null; business_name: string | null;
  approving_official: string | null; source_ref: string | null; record_holder_id: string; business_id: string | null;
}

const toPermit = (r: PermitRow): EarlierPermit => ({
  id: r.id, referenceNumber: r.reference_number, permitType: r.permit_type, permitNumber: r.permit_number,
  dateIssued: r.date_issued, validUntil: r.valid_until, location: r.location, scopeOfWork: r.scope,
  businessName: r.business_name, businessId: r.business_id, issuedBy: r.approving_official, registerRef: r.source_ref,
  holderId: r.record_holder_id,
});

interface BusinessRow {
  id: string; name: string; registration_number: string; date_registered: string; barangay: string; status: string;
  record_holder_id: string;
}
const BUSINESS_SQL = `
  select id, name, registration_number, to_char(date_registered, 'YYYY-MM-DD') as date_registered, barangay, status,
         record_holder_id
    from businesses`;
const toBusiness = (r: BusinessRow): EarlierBusiness => ({
  id: r.id, name: r.name, registrationNumber: r.registration_number, dateRegistered: r.date_registered,
  barangay: r.barangay, status: r.status, holderId: r.record_holder_id,
});

interface HolderRow {
  id: string; first_name: string; middle_name: string | null; last_name: string; suffix: string | null; barangay: string | null;
  date_of_birth: string | null; holder_facts: { suffix?: string | null; mobile?: string | null; email?: string | null } | null;
  import_ref: string | null;
}
const HOLDER_SQL = `
  select h.id, h.first_name, h.middle_name, h.last_name, h.suffix, h.barangay,
         to_char(h.date_of_birth, 'YYYY-MM-DD') as date_of_birth, h.holder_facts, i.ref as import_ref
    from applicants h left join record_imports i on i.id = h.created_by_import`;

const holderView = (h: HolderRow): HolderView => ({
  id: h.id,
  name: [h.first_name, h.middle_name, h.last_name, h.suffix ?? h.holder_facts?.suffix].filter((p) => p).join(' '),
  barangay: h.barangay, birthDate: h.date_of_birth,
  mobile: h.holder_facts?.mobile ?? null, email: h.holder_facts?.email ?? null, importRef: h.import_ref,
});

const holderFacts = (h: HolderRow): PersonFacts => ({
  surname: h.last_name, given: h.first_name, middle: h.middle_name, barangay: h.barangay,
  birthDate: h.date_of_birth, mobile: h.holder_facts?.mobile ?? null, email: h.holder_facts?.email ?? null,
});

interface CitizenRow {
  applicant_id: string; account_id: string; first_name: string; middle_name: string | null; last_name: string;
  suffix?: string | null;
  barangay: string | null; date_of_birth: string | null; email: string; mobile_number: string | null;
  verification_status: string;
}

export class RecordHolderService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lgu = new LguSettingsService(db, { audit: this.audit, clock });
  }

  private readonly lgu: LguSettingsService;

  private async citizen(tx: SqlClient, where: 'applicant' | 'account', id: string): Promise<CitizenRow | null> {
    const { rows } = await tx.query<CitizenRow>(
      `select ap.id as applicant_id, ac.id as account_id, ap.first_name, ap.middle_name, ap.last_name, ap.suffix, ap.barangay,
              to_char(ap.date_of_birth, 'YYYY-MM-DD') as date_of_birth, ac.email, ac.mobile_number, ap.verification_status
         from applicants ap join accounts ac on ac.id = ap.account_id
        where ${where === 'applicant' ? 'ap.id' : 'ac.id'} = $1
          and not ap.record_holder and ac.kind = 'applicant' and ac.erased_at is null`,
      [id],
    );
    return rows[0] ?? null;
  }

  /** The applicant record of a citizen's account, or null for anything else (a holder, an officer, nobody). */
  async applicantOfAccount(accountId: string): Promise<string | null> {
    return (await this.citizen(this.db, 'account', accountId))?.applicant_id ?? null;
  }

  private citizenFacts(c: CitizenRow): PersonFacts {
    return {
      surname: c.last_name, given: c.first_name, middle: c.middle_name, barangay: c.barangay,
      birthDate: c.date_of_birth, mobile: c.mobile_number, email: c.email,
    };
  }

  /** A holder's records not yet linked to anyone. */
  private async unlinkedRecordsOf(tx: SqlClient, holderId: string): Promise<{ permits: EarlierPermit[]; businesses: EarlierBusiness[] }> {
    const permits = await tx.query<PermitRow>(
      `${PERMIT_SQL} where a.record_holder_id = $1 and a.applicant_id = $1 and a.archived_at is null order by g.issued_date desc`, [holderId]);
    const businesses = await tx.query<BusinessRow>(
      `${BUSINESS_SQL} where record_holder_id = $1 and owner_applicant_id = $1 and archived_at is null order by date_registered desc`, [holderId]);
    return { permits: permits.rows.map(toPermit), businesses: businesses.rows.map(toBusiness) };
  }

  // ── For the officer: a citizen's records before eBPCO ─────────────────────

  /**
   * What the Citizens record shows: the records already linked, the holders
   * that may be this citizen (strongest first), and the citizen's claims.
   */
  async forCitizen(applicantId: string): Promise<{
    linked: { permits: EarlierPermit[]; businesses: EarlierBusiness[] };
    suggestions: Suggestion[];
    claims: ClaimView[];
  } | null> {
    const citizen = await this.citizen(this.db, 'applicant', applicantId);
    if (citizen === null) return null;
    const permits = await this.db.query<PermitRow>(
      `${PERMIT_SQL} where a.applicant_id = $1 and a.import_id is not null and a.archived_at is null order by g.issued_date desc`, [applicantId]);
    const businesses = await this.db.query<BusinessRow>(
      `${BUSINESS_SQL} where owner_applicant_id = $1 and import_id is not null and archived_at is null order by date_registered desc`, [applicantId]);
    return {
      linked: { permits: permits.rows.map(toPermit), businesses: businesses.rows.map(toBusiness) },
      suggestions: await this.suggestionsFor(citizen),
      claims: await this.claimsOf(citizen.account_id),
    };
  }

  private async suggestionsFor(citizen: CitizenRow): Promise<Suggestion[]> {
    const mobile = (citizen.mobile_number ?? '').replace(/\D/g, '').slice(-10);
    // A wide net in SQL (same surname, barangay, mobile or email), the judgement in `compare`.
    const { rows } = await this.db.query<HolderRow>(
      `${HOLDER_SQL}
        where h.record_holder and h.merged_into is null
          and not exists (select 1 from record_match_dismissals d where d.holder_id = h.id and d.applicant_id = $5)
          and (split_part(h.name_key, '|', 1) = $1 or h.barangay = $2
               or ($3 <> '' and right(regexp_replace(coalesce(h.holder_facts->>'mobile', ''), '\\D', '', 'g'), 10) = $3)
               or lower(coalesce(h.holder_facts->>'email', '')) = $4)
        limit 500`,
      [surnameKey(citizen.last_name), citizen.barangay ?? '', mobile, citizen.email.toLowerCase(), citizen.applicant_id],
    );
    const out: Suggestion[] = [];
    for (const holder of rows) {
      const match = compare(holderFacts(holder), this.citizenFacts(citizen));
      if (match === null) continue;
      const records = await this.unlinkedRecordsOf(this.db, holder.id);
      if (records.permits.length === 0 && records.businesses.length === 0) continue;
      out.push({ holder: holderView(holder), strength: match.strength, reasons: match.reasons, ...records });
    }
    return out.sort((a, b) => (a.strength === b.strength ? 0 : a.strength === 'strong' ? -1 : 1)).slice(0, 20);
  }

  /** Citizens a holder may be, for an officer working from an imported record. */
  async candidatesFor(holderId: string): Promise<{
    holder: HolderView; records: { permits: EarlierPermit[]; businesses: EarlierBusiness[] };
    linkedTo: { applicantId: string; name: string } | null;
    candidates: { applicantId: string; accountId: string; name: string; barangay: string | null; verification: string;
      strength: MatchStrength; reasons: readonly string[] }[];
  } | null> {
    const found = await this.db.query<HolderRow & { merged_into: string | null }>(
      `${HOLDER_SQL.replace('select h.id,', 'select h.merged_into, h.id,')} where h.id = $1 and h.record_holder`, [holderId]);
    const holder = found.rows[0];
    if (holder === undefined) return null;
    const mobile = (holder.holder_facts?.mobile ?? '').replace(/\D/g, '').slice(-10);
    const { rows } = await this.db.query<CitizenRow>(
      `select ap.id as applicant_id, ac.id as account_id, ap.first_name, ap.middle_name, ap.last_name, ap.barangay,
              to_char(ap.date_of_birth, 'YYYY-MM-DD') as date_of_birth, ac.email, ac.mobile_number, ap.verification_status
         from applicants ap join accounts ac on ac.id = ap.account_id
        where not ap.record_holder and ac.kind = 'applicant' and ac.erased_at is null and ac.removed_at is null
          and not exists (select 1 from record_match_dismissals d where d.holder_id = $5 and d.applicant_id = ap.id)
          and (lower(regexp_replace(ap.last_name, '[^A-Za-z0-9]', '', 'g')) = $1 or ap.barangay = $2
               or ($3 <> '' and right(regexp_replace(coalesce(ac.mobile_number, ''), '\\D', '', 'g'), 10) = $3)
               or ($4 <> '' and ac.email_normalised = $4))
        limit 500`,
      [surnameKey(holder.last_name), holder.barangay ?? '', mobile, (holder.holder_facts?.email ?? '').toLowerCase(), holderId],
    );
    const candidates = rows.flatMap((c) => {
      const match = compare(holderFacts(holder), this.citizenFacts(c));
      return match === null ? [] : [{
        applicantId: c.applicant_id, accountId: c.account_id,
        name: [c.first_name, c.middle_name, c.last_name].filter((p) => p).join(' '),
        barangay: c.barangay, verification: c.verification_status, ...match,
      }];
    }).sort((a, b) => (a.strength === b.strength ? 0 : a.strength === 'strong' ? -1 : 1)).slice(0, 20);
    let linkedTo: { applicantId: string; name: string } | null = null;
    const linkedOwner = await this.db.query<{ id: string; name: string }>(
      `select ap.id, ${displayNameSql('ap')} as name from applicants ap
        where ap.id in (select applicant_id from applications where record_holder_id = $1 and applicant_id <> $1
                        union select owner_applicant_id from businesses where record_holder_id = $1 and owner_applicant_id <> $1)
        limit 1`, [holderId]);
    if (linkedOwner.rows[0] !== undefined) linkedTo = { applicantId: linkedOwner.rows[0].id, name: linkedOwner.rows[0].name };
    return { holder: holderView(holder), records: await this.unlinkedRecordsOf(this.db, holderId), linkedTo, candidates };
  }

  // ── Linking ───────────────────────────────────────────────────────────────

  /**
   * Moves a holder's records to a citizen's account -- all of them, or the
   * ones named. The holder is merged into the citizen once nothing is left
   * with it, so a later import naming the same person goes straight to them.
   */
  async link(options: {
    officer: Caller; holderId: string; applicantId: string;
    applicationIds?: readonly string[] | undefined; businessIds?: readonly string[] | undefined;
  }): Promise<{ ok: true; permits: number; businesses: number } | RecordHolderRefusal> {
    return this.db.transaction(async (tx) => {
      const holder = await tx.query<{ id: string; name: string }>(
        `select id, ${displayNameSql('applicants')} as name from applicants where id = $1 and record_holder for update`,
        [options.holderId]);
      if (holder.rows[0] === undefined) return { ok: false, reason: 'not-found', detail: 'No such record holder.' };
      const citizen = await this.citizen(tx, 'applicant', options.applicantId);
      if (citizen === null) {
        return { ok: false, reason: 'not-a-citizen', detail: 'Records can only be linked to a citizen\'s own account.' };
      }
      const named = options.applicationIds !== undefined || options.businessIds !== undefined;
      const permits = await tx.query<{ id: string; reference_number: string }>(
        `update applications set applicant_id = $2, updated_at = $3, updated_by = $4
          where record_holder_id = $1 and applicant_id = $1 and ($5::uuid[] is null or id = any($5::uuid[]))
          returning id, reference_number`,
        [options.holderId, options.applicantId, this.clock(), options.officer.accountId,
         named ? options.applicationIds ?? [] : null]);
      const businesses = await tx.query<{ id: string }>(
        `update businesses set owner_applicant_id = $2, updated_at = $3
          where record_holder_id = $1 and owner_applicant_id = $1 and ($4::uuid[] is null or id = any($4::uuid[]))
          returning id`,
        [options.holderId, options.applicantId, this.clock(), named ? options.businessIds ?? [] : null]);
      if (permits.rowCount + businesses.rowCount === 0) {
        return { ok: false, reason: 'nothing-to-link', detail: 'None of those records is still waiting to be linked.' };
      }
      const left = await this.unlinkedRecordsOf(tx, options.holderId);
      if (left.permits.length === 0 && left.businesses.length === 0) {
        await tx.query(
          'update applicants set merged_into = $2, merged_at = $3, merged_by = $4 where id = $1',
          [options.holderId, options.applicantId, this.clock(), options.officer.accountId]);
      }
      // A claim for a record now theirs is answered by the link.
      await tx.query(
        `update record_claims set status = 'confirmed', decided_at = $3, decided_by = $4
          where status = 'pending' and account_id = $1 and application_id = any($2::uuid[])`,
        [citizen.account_id, permits.rows.map((p) => p.id), this.clock(), options.officer.accountId]);
      await this.audit.append({
        action: 'records.linked', subjectType: 'account', subjectId: citizen.account_id,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: {
          holderId: options.holderId, holderName: holder.rows[0].name,
          permits: permits.rows.map((p) => p.reference_number), businesses: businesses.rows.map((b) => b.id),
        },
      }, tx);
      const what = [
        permits.rowCount > 0 ? `${permits.rowCount} permit${permits.rowCount === 1 ? '' : 's'}` : null,
        businesses.rowCount > 0 ? `${businesses.rowCount} business${businesses.rowCount === 1 ? '' : 'es'}` : null,
      ].filter((p) => p !== null).join(' and ');
      await tx.query(
        `insert into notifications (account_id, type, title, body, deep_link) values ($1, 'account-update', $2, $3, '/applications')`,
        [citizen.account_id, 'Your earlier records are on your account',
         `${wordingOf(await this.lgu.current(tx)).TheLgu} matched ${what} from before eBPCO to your account. `
           + 'You can see them under "Issued before eBPCO".'],
      );
      return { ok: true, permits: permits.rowCount, businesses: businesses.rowCount };
    });
  }

  /**
   * Takes a holder's records back from the citizen they were linked to -- all
   * of them, or the ones named. Refused while something filed in eBPCO rests
   * on one of them (a renewal of the permit, an application for the business).
   */
  async unlink(options: {
    officer: Caller; holderId: string; reason: string;
    applicationIds?: readonly string[] | undefined; businessIds?: readonly string[] | undefined;
  }): Promise<{ ok: true; permits: number; businesses: number } | RecordHolderRefusal> {
    return this.db.transaction(async (tx) => {
      const holder = await tx.query<{ id: string }>(
        'select id from applicants where id = $1 and record_holder for update', [options.holderId]);
      if (holder.rows[0] === undefined) return { ok: false, reason: 'not-found', detail: 'No such record holder.' };
      const named = options.applicationIds !== undefined || options.businessIds !== undefined;
      const appIds = named ? options.applicationIds ?? [] : null;
      const bizIds = named ? options.businessIds ?? [] : null;
      const resting = await tx.query<{ n: number }>(
        `select (select count(*) from applications r join applications a on a.id = r.renews_permit_id
                  where a.record_holder_id = $1 and a.applicant_id <> $1 and r.import_id is null
                    and ($2::uuid[] is null or a.id = any($2::uuid[])))
              + (select count(*) from applications r join businesses b on b.id = r.business_id
                  where b.record_holder_id = $1 and b.owner_applicant_id <> $1 and r.import_id is null
                    and ($3::uuid[] is null or b.id = any($3::uuid[]))) as n`,
        [options.holderId, appIds, bizIds]);
      if (Number(resting.rows[0]?.n ?? 0) > 0) {
        return {
          ok: false, reason: 'in-use',
          detail: 'An application filed in eBPCO rests on one of these records (a renewal, or a filing for the business). It stays linked.',
        };
      }
      const owner = await tx.query<{ account_id: string }>(
        `select ap.account_id from applicants ap where ap.id in (
           select applicant_id from applications where record_holder_id = $1 and applicant_id <> $1
           union select owner_applicant_id from businesses where record_holder_id = $1 and owner_applicant_id <> $1) limit 1`,
        [options.holderId]);
      const permits = await tx.query<{ reference_number: string }>(
        `update applications set applicant_id = record_holder_id, updated_at = $2, updated_by = $3
          where record_holder_id = $1 and applicant_id <> $1 and ($4::uuid[] is null or id = any($4::uuid[]))
          returning reference_number`,
        [options.holderId, this.clock(), options.officer.accountId, appIds]);
      const businesses = await tx.query<{ id: string }>(
        `update businesses set owner_applicant_id = record_holder_id, updated_at = $2
          where record_holder_id = $1 and owner_applicant_id <> $1 and ($3::uuid[] is null or id = any($3::uuid[]))
          returning id`,
        [options.holderId, this.clock(), bizIds]);
      if (permits.rowCount + businesses.rowCount === 0) {
        return { ok: false, reason: 'nothing-to-link', detail: 'None of those records is linked to an account.' };
      }
      await tx.query(
        'update applicants set merged_into = null, merged_at = null, merged_by = null where id = $1', [options.holderId]);
      await this.audit.append({
        action: 'records.unlinked', subjectType: 'account', subjectId: owner.rows[0]?.account_id ?? null,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: {
          holderId: options.holderId, reason: options.reason.trim(),
          permits: permits.rows.map((p) => p.reference_number), businesses: businesses.rows.map((b) => b.id),
        },
      }, tx);
      return { ok: true, permits: permits.rowCount, businesses: businesses.rowCount };
    });
  }

  /** "Not the same person": the suggestion is not made again. */
  async dismiss(options: { officer: Caller; holderId: string; applicantId: string }): Promise<{ ok: true } | RecordHolderRefusal> {
    const holder = await this.db.query('select 1 from applicants where id = $1 and record_holder', [options.holderId]);
    if (holder.rows.length === 0) return { ok: false, reason: 'not-found', detail: 'No such record holder.' };
    const citizen = await this.citizen(this.db, 'applicant', options.applicantId);
    if (citizen === null) return { ok: false, reason: 'not-a-citizen', detail: 'No such citizen.' };
    await this.db.query(
      `insert into record_match_dismissals (holder_id, applicant_id, dismissed_by, dismissed_at) values ($1,$2,$3,$4)
       on conflict do nothing`,
      [options.holderId, options.applicantId, options.officer.accountId, this.clock()]);
    return { ok: true };
  }

  // ── For the citizen ────────────────────────────────────────────────────────

  /** The permits from before eBPCO on the caller's account. */
  async earlierPermits(accountId: string): Promise<EarlierPermit[]> {
    const { rows } = await this.db.query<PermitRow>(
      `${PERMIT_SQL}
        join applicants ap on ap.id = a.applicant_id
       where ap.account_id = $1 and a.import_id is not null and a.archived_at is null
       order by g.issued_date desc`,
      [accountId]);
    // The holder is the LGU's bookkeeping, not the citizen's business.
    return rows.map((row) => {
      const { holderId: _holder, ...permit } = toPermit(row);
      return permit;
    });
  }

  async claimsOf(accountId: string): Promise<ClaimView[]> {
    const { rows } = await this.db.query<{
      id: string; permit_number: string; date_issued: string | null; or_number: string | null;
      status: ClaimView['status']; note: string | null; created_at: Date; decided_at: Date | null;
    }>(
      `select id, permit_number, to_char(date_issued, 'YYYY-MM-DD') as date_issued, or_number, status, note, created_at, decided_at
         from record_claims where account_id = $1 order by created_at desc`, [accountId]);
    return rows.map((r) => ({
      id: r.id, permitNumber: r.permit_number, dateIssued: r.date_issued, orNumber: r.or_number,
      status: r.status, note: r.note, createdAt: r.created_at.toISOString(), decidedAt: r.decided_at?.toISOString() ?? null,
    }));
  }

  /**
   * A citizen says a permit from before eBPCO is theirs. Answered the same
   * whether or not the number is on file -- the reply must not tell anyone
   * which permits the LGU holds -- and decided by an officer.
   */
  async claim(options: {
    accountId: string; permitNumber: string; dateIssued: string | null; orNumber: string | null;
  }): Promise<{ ok: true; claim: ClaimView } | RecordHolderRefusal> {
    const permitNumber = options.permitNumber.replace(/\s+/g, ' ').trim();
    if (permitNumber === '' || (options.dateIssued === null && (options.orNumber ?? '').trim() === '')) {
      return { ok: false, reason: 'invalid', detail: 'Give the permit number and either the date it was issued or the OR number.' };
    }
    const citizen = await this.citizen(this.db, 'account', options.accountId);
    if (citizen === null) return { ok: false, reason: 'not-a-citizen', detail: 'Only a citizen account can claim a record.' };
    const pending = await this.db.query<{ n: number }>(
      `select count(*)::int as n from record_claims where account_id = $1 and status = 'pending'`, [options.accountId]);
    if (Number(pending.rows[0]?.n ?? 0) >= 10) {
      const lgu = wordingOf(await this.lgu.current());
      return { ok: false, reason: 'too-many', detail: `You have 10 claims waiting. ${lgu.TheLgu} will answer those first.` };
    }
    const already = await this.db.query(
      `select 1 from record_claims
        where account_id = $1 and status = 'pending'
          and upper(regexp_replace(permit_number, '[^A-Za-z0-9]', '', 'g')) = $2`,
      [options.accountId, identifierKey(permitNumber)]);
    if (already.rows.length > 0) {
      const lgu = wordingOf(await this.lgu.current());
      return { ok: false, reason: 'decided', detail: `You already claimed this permit; ${lgu.theLgu} will answer it.` };
    }
    const record = await this.db.query<{ id: string }>(
      `select a.id from generated_permits g join applications a on a.id = g.application_id
        where g.permit_number_key = $1 and a.import_id is not null and g.archived_at is null limit 1`,
      [identifierKey(permitNumber)]);
    const { rows } = await this.db.query<{ id: string }>(
      `insert into record_claims (account_id, permit_number, date_issued, or_number, application_id, created_at)
       values ($1,$2,$3::date,$4,$5,$6) returning id`,
      [options.accountId, permitNumber, options.dateIssued, options.orNumber?.trim() || null,
       record.rows[0]?.id ?? null, this.clock()]);
    const name = displayName({ first: citizen.first_name, middle: citizen.middle_name, last: citizen.last_name, suffix: citizen.suffix ?? null });
    await this.db.query(
      `insert into staff_notifications (account_id, type, application_id, routed_to_role, title, body, deep_link)
       select distinct on (a.id) a.id, 'record-claimed', null, r.role, 'Earlier permit claimed',
              $1 || ' says permit ' || $2 || ' from before eBPCO is theirs. Confirm it under Citizens.', '/citizens'
         from accounts a join account_roles r on r.account_id = a.id
        where r.role in ('records-officer', 'administrator', 'super-admin') and a.kind = 'staff'
          and a.disabled_at is null and a.removed_at is null
       on conflict do nothing`,
      [name, permitNumber]);
    await this.audit.append({
      action: 'records.claimed', subjectType: 'account', subjectId: options.accountId,
      outcome: 'allowed', actorAccountId: options.accountId, actorRole: 'applicant',
      afterState: { claimId: rows[0]!.id, permitNumber },
    });
    return { ok: true, claim: (await this.claimsOf(options.accountId)).find((c) => c.id === rows[0]!.id)! };
  }

  // ── Claims, for the officer ───────────────────────────────────────────────

  async claims(status: 'pending' | 'confirmed' | 'rejected' | 'all' = 'pending'): Promise<StaffClaimView[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `select id from record_claims where ($1 = 'all' or status = $1) order by created_at desc limit 200`, [status]);
    const out: StaffClaimView[] = [];
    for (const r of rows) {
      const view = await this.claimView(r.id);
      if (view !== null) out.push(view);
    }
    return out;
  }

  async claimView(claimId: string): Promise<StaffClaimView | null> {
    const { rows } = await this.db.query<{
      id: string; account_id: string; permit_number: string; date_issued: string | null; or_number: string | null;
      application_id: string | null; status: ClaimView['status']; note: string | null; created_at: Date; decided_at: Date | null;
    }>(
      `select id, account_id, permit_number, to_char(date_issued, 'YYYY-MM-DD') as date_issued, or_number,
              application_id, status, note, created_at, decided_at
         from record_claims where id = $1`, [claimId]);
    const claim = rows[0];
    if (claim === undefined) return null;
    const citizen = await this.citizen(this.db, 'account', claim.account_id);
    if (citizen === null) return null;
    let record: StaffClaimView['record'] = null;
    if (claim.application_id !== null) {
      const permit = await this.db.query<PermitRow & { record_holder_id: string; applicant_id: string; or_number: string | null }>(
        `${PERMIT_SQL.replace('select a.id,', 'select a.record_holder_id, a.applicant_id, a.form->\'imported\'->>\'orNumber\' as or_number, a.id,')}
          where a.id = $1`, [claim.application_id]);
      const p = permit.rows[0];
      if (p !== undefined) {
        const holder = (await this.db.query<HolderRow>(`${HOLDER_SQL} where h.id = $1`, [p.record_holder_id])).rows[0]!;
        const match = compare(holderFacts(holder), this.citizenFacts(citizen));
        record = {
          ...toPermit(p), holder: holderView(holder),
          linkedToSomeoneElse: p.applicant_id !== p.record_holder_id && p.applicant_id !== citizen.applicant_id,
          agrees: {
            dateIssued: claim.date_issued === null ? null : claim.date_issued === p.date_issued,
            orNumber: claim.or_number === null || p.or_number === null
              ? null : identifierKey(claim.or_number) === identifierKey(p.or_number),
          },
          match: match === null ? null : { strength: match.strength, reasons: match.reasons },
        };
      }
    }
    return {
      id: claim.id, permitNumber: claim.permit_number, dateIssued: claim.date_issued, orNumber: claim.or_number,
      status: claim.status, note: claim.note, createdAt: claim.created_at.toISOString(),
      decidedAt: claim.decided_at?.toISOString() ?? null,
      citizen: {
        accountId: citizen.account_id, applicantId: citizen.applicant_id,
        name: [citizen.first_name, citizen.middle_name, citizen.last_name].filter((p) => p).join(' '),
        verification: citizen.verification_status,
      },
      record,
    };
  }

  /** Confirms a claim: the one permit it names moves to the citizen. */
  async confirmClaim(options: { officer: Caller; claimId: string; note: string | null }): Promise<{ ok: true; claim: StaffClaimView } | RecordHolderRefusal> {
    const view = await this.claimView(options.claimId);
    if (view === null) return { ok: false, reason: 'not-found', detail: 'No such claim.' };
    if (view.status !== 'pending') return { ok: false, reason: 'decided', detail: 'This claim was already decided.' };
    if (view.record === null) {
      return { ok: false, reason: 'no-record', detail: 'No imported permit has that number. Find the record, or decline the claim with the reason.' };
    }
    if (view.record.linkedToSomeoneElse) {
      return { ok: false, reason: 'in-use', detail: 'That permit is linked to another citizen. Unlink it there first if that link was wrong.' };
    }
    // The permit's business goes with it while the holder still has it. An
    // imported permit is tied to the holder's imported business, and a permit
    // moved without it named a business the citizen does not own: every
    // renewal was then refused (permit-business-mismatch / business-not-yours).
    // link() moves a business only while the holder still owns it, so naming
    // one already linked elsewhere changes nothing.
    const permitBusiness = await this.db.query<{ business_id: string | null }>(
      'select business_id from applications where id = $1', [view.record.id]);
    const businessId = permitBusiness.rows[0]?.business_id ?? null;
    const linked = await this.link({
      officer: options.officer, holderId: view.record.holder.id, applicantId: view.citizen.applicantId,
      applicationIds: [view.record.id], businessIds: businessId === null ? [] : [businessId],
    });
    if (!linked.ok && linked.reason !== 'nothing-to-link') return linked;
    await this.db.query(
      `update record_claims set status = 'confirmed', note = coalesce($2, note), decided_at = $3, decided_by = $4 where id = $1`,
      [options.claimId, options.note?.trim() || null, this.clock(), options.officer.accountId]);
    return { ok: true, claim: (await this.claimView(options.claimId))! };
  }

  /** Declines a claim, with the reason the citizen is told. */
  async rejectClaim(options: { officer: Caller; claimId: string; note: string }): Promise<{ ok: true; claim: StaffClaimView } | RecordHolderRefusal> {
    const view = await this.claimView(options.claimId);
    if (view === null) return { ok: false, reason: 'not-found', detail: 'No such claim.' };
    if (view.status !== 'pending') return { ok: false, reason: 'decided', detail: 'This claim was already decided.' };
    await this.db.transaction(async (tx) => {
      await tx.query(
        `update record_claims set status = 'rejected', note = $2, decided_at = $3, decided_by = $4 where id = $1`,
        [options.claimId, options.note.trim(), this.clock(), options.officer.accountId]);
      await tx.query(
        `insert into notifications (account_id, type, title, body, deep_link) values ($1, 'account-update', $2, $3, '/applications')`,
        [view.citizen.accountId, 'About your earlier permit',
         `${wordingOf(await this.lgu.current(tx)).TheLgu} could not confirm permit ${view.permitNumber} as yours: `
           + options.note.trim()]);
      await this.audit.append({
        action: 'records.claim-declined', subjectType: 'account', subjectId: view.citizen.accountId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { claimId: options.claimId, permitNumber: view.permitNumber, note: options.note.trim() },
      }, tx);
    });
    return { ok: true, claim: (await this.claimView(options.claimId))! };
  }

  // ── The dashboard's "Records before eBPCO" ────────────────────────────────
  //
  // Also what the Admin dashboard adds to its own figures (owner, 4 Nov 2026:
  // imported records reflect in the KPI cards and charts): by month and status
  // for the overview and the status donut, by business for "Applications by
  // business". Never for work queues or processing times: an imported permit
  // was finished before eBPCO and has no processing history.

  async summary(): Promise<{
    permits: {
      total: number; linked: number;
      byYear: { year: string; count: number }[];
      byMonth: { month: string; count: number }[];
      byType: { permitType: string; count: number }[];
      byStatus: { status: string; count: number }[];
      byBusiness: { business: string; count: number }[];
    };
    businesses: { total: number; linked: number };
    holdersWaiting: number;
    claimsPending: number;
    imports: number;
  }> {
    const permits = await this.db.query<{ total: number; linked: number }>(
      `select count(*)::int as total, count(*) filter (where applicant_id <> record_holder_id)::int as linked
         from applications where import_id is not null and archived_at is null`);
    const byYear = await this.db.query<{ year: string; count: number }>(
      `select to_char(g.issued_date at time zone 'Asia/Manila', 'YYYY') as year, count(*)::int as count
         from applications a join generated_permits g on g.application_id = a.id
        where a.import_id is not null and a.archived_at is null group by 1 order by 1`);
    const byMonth = await this.db.query<{ month: string; count: number }>(
      `select to_char(g.issued_date at time zone 'Asia/Manila', 'YYYY-MM') as month, count(*)::int as count
         from applications a join generated_permits g on g.application_id = a.id
        where a.import_id is not null and a.archived_at is null group by 1 order by 1`);
    const byType = await this.db.query<{ permitType: string; count: number }>(
      `select permit_type as "permitType", count(*)::int as count from applications
        where import_id is not null and archived_at is null group by 1 order by 2 desc, 1`);
    const byStatus = await this.db.query<{ status: string; count: number }>(
      `select lifecycle_status as status, count(*)::int as count from applications
        where import_id is not null and archived_at is null group by 1 order by 2 desc, 1`);
    const byBusiness = await this.db.query<{ business: string; count: number }>(
      `select b.name as business, count(*)::int as count
         from applications a join businesses b on b.id = a.business_id
        where a.import_id is not null and a.archived_at is null group by 1 order by 2 desc, 1 limit 50`);
    const businesses = await this.db.query<{ total: number; linked: number }>(
      `select count(*)::int as total, count(*) filter (where owner_applicant_id <> record_holder_id)::int as linked
         from businesses where import_id is not null and archived_at is null`);
    const rest = await this.db.query<{ holders: number; claims: number; imports: number }>(
      `select (select count(*)::int from applicants h where h.record_holder and h.merged_into is null
                 and (exists (select 1 from applications a where a.applicant_id = h.id and a.archived_at is null)
                      or exists (select 1 from businesses b where b.owner_applicant_id = h.id and b.archived_at is null))) as holders,
              (select count(*)::int from record_claims where status = 'pending') as claims,
              (select count(*)::int from record_imports where finished_at is not null and undone_at is null) as imports`);
    return {
      permits: {
        ...permits.rows[0]!, byYear: byYear.rows, byMonth: byMonth.rows, byType: byType.rows,
        byStatus: byStatus.rows, byBusiness: byBusiness.rows,
      },
      businesses: businesses.rows[0]!,
      holdersWaiting: rest.rows[0]!.holders, claimsPending: rest.rows[0]!.claims, imports: rest.rows[0]!.imports,
    };
  }
}
