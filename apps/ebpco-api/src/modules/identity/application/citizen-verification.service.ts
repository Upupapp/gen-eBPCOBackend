import { SqlClient } from '../../../persistence/sql-client';
import { cleanIdentifier } from '../../../common/standards/identifier';
import { displayNameSql } from '../../../common/standards/person-name';
import { inspect } from '../../documents/domain/content-inspection';
import { scrub } from '../../documents/domain/metadata-scrubber';
import { MalwareScanner } from '../../documents/domain/malware-scanner';
import { ObjectStore, newObjectKey } from '../../documents/domain/object-store';
import { AuditService } from '../../compliance/application/audit.service';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { LguWording, UNCONFIGURED_WORDING, wordingOf } from '../../lgu-settings/domain/lgu';

/**
 * Verifying a citizen's account (migration 067, owner request 2026-10-21:
 * "the user accounts need to be verified first by admin before they can use
 * eBPCO").
 *
 * The pattern is eGovPH's: anyone may register and sign in, but filing needs
 * a verified account. The citizen uploads one valid government ID (front, and
 * the back when it carries details); an Administrator or the Super Admin
 * compares it with the profile and verifies the account, or returns it with
 * the reason, and the citizen uploads again. A citizen who comes to the
 * counter can be verified in person, with no upload.
 *
 * Only filing is gated (SubmissionService, and the draft submit route): an
 * unverified citizen can still prepare drafts, register businesses and read
 * requirements, so the wait costs them nothing they could have done.
 */

export const ACCEPTED_IDS = [
  'PhilSys National ID (PhilID / ePhilID)',
  'Passport',
  "Driver's License",
  'UMID',
  'SSS ID',
  'GSIS eCard',
  'PRC ID',
  'Postal ID',
  "Voter's ID / Voter's Certification",
  'PhilHealth ID',
  'TIN ID',
  'Senior Citizen ID',
  'PWD ID',
  'Other government-issued ID with photo',
] as const;

export type VerificationStatus = 'unsubmitted' | 'pending' | 'verified' | 'rejected';

export interface Verification {
  readonly status: VerificationStatus;
  readonly submittedAt: string | null;
  readonly decidedAt: string | null;
  /** The reason a submission was returned, or an officer's note on a verification. */
  readonly note: string | null;
  readonly idType: string | null;
  readonly idNumber: string | null;
  readonly hasFront: boolean;
  readonly hasBack: boolean;
  /** Who decided it, by name, for staff screens. */
  readonly decidedBy: string | null;
}

export interface IdImage { readonly fileName: string; readonly bytes: Buffer }

export type SubmitOutcome =
  | { readonly ok: true; readonly verification: Verification }
  | { readonly ok: false; readonly reason: 'no-applicant-record' | 'already-verified' | 'invalid-file' | 'infected'; readonly detail: string };

export type DecideOutcome =
  | { readonly ok: true; readonly verification: Verification }
  | { readonly ok: false; readonly reason: 'not-found' | 'already-verified' | 'not-pending' | 'reason-required'; readonly detail: string };

const MAX_ID_BYTES = 8 * 1024 * 1024;

type Row = {
  verification_status: VerificationStatus; verification_submitted_at: Date | null;
  verification_decided_at: Date | null; verification_note: string | null; id_type: string | null;
  id_number: string | null; id_front_key: string | null; id_back_key: string | null; decided_by: string | null;
};

const SELECT = `select ap.verification_status, ap.verification_submitted_at, ap.verification_decided_at,
                      ap.verification_note, ap.id_type, ap.id_number, ap.id_front_key, ap.id_back_key,
                      coalesce(nullif(trim(d.full_name), ''), d.email) as decided_by
                 from applicants ap left join accounts d on d.id = ap.verification_decided_by`;

const toVerification = (row: Row): Verification => ({
  status: row.verification_status,
  submittedAt: row.verification_submitted_at?.toISOString() ?? null,
  decidedAt: row.verification_decided_at?.toISOString() ?? null,
  note: row.verification_note,
  idType: row.id_type,
  idNumber: row.id_number,
  hasFront: row.id_front_key !== null,
  hasBack: row.id_back_key !== null,
  decidedBy: row.decided_by,
});

/**
 * Why an applicant cannot file yet, in their words -- or null when they can.
 * `lgu`: how the configured LGU is named ("the Municipality", "the City").
 */
export function filingBlockedBy(verification: Verification | null, lgu: LguWording = UNCONFIGURED_WORDING): string | null {
  switch (verification?.status ?? 'verified') {
    case 'verified': return null;
    case 'pending':
      return `Your account is still being verified by ${lgu.theLgu}. You can submit once it is verified; `
        + 'you will be notified. Your application is saved as a draft until then.';
    case 'rejected':
      return `Your ID was not accepted${verification?.note ? `: ${verification.note}` : ''}. `
        + 'Upload a valid ID again under Profile > Account verification, then submit once it is verified.';
    default:
      return 'Verify your account before submitting: upload a valid government ID under Profile > Account '
        + `verification. ${lgu.TheLgu} checks it, then you can submit.`;
  }
}

/**
 * Tells whoever decides a verification (the Administrators and the Super
 * Admin) that an account is waiting: on an ID upload, and when a verified
 * citizen's name change sends the account back to them (RectificationService).
 */
export async function announceVerificationRequest(
  db: SqlClient, name: string, why: 'id-sent' | 'name-changed' = 'id-sent',
): Promise<void> {
  const body = why === 'id-sent'
    ? ' sent a valid ID to verify their account. Review it under Citizens.'
    : ' changed the name on a verified account. Compare it with their ID again under Citizens.';
  await db.query(
    `insert into staff_notifications (account_id, type, application_id, routed_to_role, title, body, deep_link)
     select distinct on (a.id) a.id, 'citizen-verification-requested', null, r.role, 'Account to verify',
            $1::text || $2::text, '/citizens'
       from accounts a join account_roles r on r.account_id = a.id
      where r.role in ('administrator', 'super-admin') and a.kind = 'staff'
        and a.disabled_at is null and a.removed_at is null
     on conflict do nothing`,
    [name, body],
  );
}

export class CitizenVerificationService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    private readonly store: ObjectStore,
    private readonly scanner: MalwareScanner,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
  }

  /** The account's verification, or null for an account with no applicant record (staff). */
  async of(accountId: string, db: SqlClient = this.db): Promise<Verification | null> {
    const { rows } = await db.query<Row>(`${SELECT} where ap.account_id = $1`, [accountId]);
    return rows[0] === undefined ? null : toVerification(rows[0]);
  }

  /** What the citizen said they would mainly apply for at sign-up, or null. */
  async registeredAsOf(accountId: string): Promise<'residential' | 'business' | 'both' | null> {
    const { rows } = await this.db.query<{ registered_as: 'residential' | 'business' | 'both' | null }>(
      'select registered_as from applicants where account_id = $1', [accountId],
    );
    return rows[0]?.registered_as ?? null;
  }

  /** The citizen sends (or sends again) their ID. */
  async submit(accountId: string, input: {
    idType: string; idNumber: string; front: IdImage; back: IdImage | null;
  }): Promise<SubmitOutcome> {
    const current = await this.of(accountId);
    if (current === null) {
      return { ok: false, reason: 'no-applicant-record', detail: 'This account has no applicant profile.' };
    }
    if (current.status === 'verified') {
      return { ok: false, reason: 'already-verified', detail: 'This account is already verified.' };
    }

    const stored: { key: string; type: string }[] = [];
    for (const image of [input.front, input.back]) {
      if (image === null) continue;
      const checked = await this.checked(image);
      if (!checked.ok) {
        await Promise.all(stored.map((s) => this.store.delete(s.key).catch(() => undefined)));
        return checked;
      }
      const key = newObjectKey();
      await this.store.put(key, checked.bytes, checked.type);
      stored.push({ key, type: checked.type });
    }
    const [front, back] = [stored[0]!, stored[1] ?? null];

    const before = await this.db.query<{ id_front_key: string | null; id_back_key: string | null; name: string }>(
      `select id_front_key, id_back_key, ${displayNameSql('applicants')} as name
         from applicants where account_id = $1`, [accountId],
    );
    await this.db.query(
      `update applicants
          set id_type = $2, id_number = $3,
              id_front_key = $4, id_front_content_type = $5, id_back_key = $6, id_back_content_type = $7,
              verification_status = 'pending', verification_submitted_at = $8,
              verification_decided_at = null, verification_decided_by = null, verification_note = null
        where account_id = $1`,
      // The ID number trimmed, spaces collapsed, letters in capitals (ED-32):
      // "n01-12 345678 " and "N01-12 345678" are the same card.
      [accountId, input.idType.trim(), (cleanIdentifier(input.idNumber) ?? input.idNumber.trim()).toUpperCase(),
       front.key, front.type,
       back?.key ?? null, back?.type ?? null, this.clock()],
    );
    for (const old of [before.rows[0]?.id_front_key, before.rows[0]?.id_back_key]) {
      if (old) await this.store.delete(old).catch(() => undefined);
    }

    await this.audit.append({
      action: 'account.verification-submitted', subjectType: 'account', subjectId: accountId,
      outcome: 'allowed', actorAccountId: accountId, actorRole: 'applicant',
      afterState: { idType: input.idType.trim(), back: back !== null, resubmitted: current.status === 'rejected' },
    });

    await announceVerificationRequest(this.db, before.rows[0]?.name || 'A citizen');

    return { ok: true, verification: (await this.of(accountId))! };
  }

  /** An officer verifies the account -- from the uploaded ID, or in person at the counter. */
  async verify(officerId: string, citizenAccountId: string, note: string | null): Promise<DecideOutcome> {
    const current = await this.of(citizenAccountId);
    if (current === null) return { ok: false, reason: 'not-found', detail: 'No such citizen.' };
    if (current.status === 'verified') {
      return { ok: false, reason: 'already-verified', detail: 'This account is already verified.' };
    }
    await this.decide(officerId, citizenAccountId, 'verified', note?.trim() || null);
    const lgu = wordingOf(await new LguSettingsService(this.db).current());
    await this.notify(citizenAccountId, 'Your account is verified',
      `${lgu.TheLgu} verified your account. You can now submit permit applications.`);
    return { ok: true, verification: (await this.of(citizenAccountId))! };
  }

  /** An officer returns the ID with the reason; the citizen uploads again. */
  async reject(officerId: string, citizenAccountId: string, reason: string): Promise<DecideOutcome> {
    const current = await this.of(citizenAccountId);
    if (current === null) return { ok: false, reason: 'not-found', detail: 'No such citizen.' };
    if (current.status !== 'pending') {
      return {
        ok: false, reason: 'not-pending',
        detail: 'Only an account waiting for verification can be returned. This one has no ID to review.',
      };
    }
    if (reason.trim().length < 10) {
      return {
        ok: false, reason: 'reason-required',
        detail: 'Say what is wrong with the ID, so the citizen knows what to upload instead.',
      };
    }
    await this.decide(officerId, citizenAccountId, 'rejected', reason.trim());
    await this.notify(citizenAccountId, 'Your ID was not accepted',
      `${reason.trim()} Upload a valid ID again under Profile > Account verification.`);
    return { ok: true, verification: (await this.of(citizenAccountId))! };
  }

  /** The bytes of one side of the uploaded ID, for the officer reviewing it. */
  async image(citizenAccountId: string, side: 'front' | 'back'): Promise<{ contentType: string; bytes: Buffer } | null> {
    const { rows } = await this.db.query<{ key: string | null; type: string | null }>(
      side === 'front'
        ? 'select id_front_key as key, id_front_content_type as type from applicants where account_id = $1'
        : 'select id_back_key as key, id_back_content_type as type from applicants where account_id = $1',
      [citizenAccountId],
    );
    const row = rows[0];
    if (row === undefined || row.key === null || row.type === null) return null;
    const bytes = await this.store.get(row.key);
    return bytes === null ? null : { contentType: row.type, bytes };
  }

  private async decide(
    officerId: string, citizenAccountId: string, status: 'verified' | 'rejected', note: string | null,
  ): Promise<void> {
    await this.db.query(
      `update applicants set verification_status = $2, verification_decided_at = $3,
                             verification_decided_by = $4, verification_note = $5
        where account_id = $1`,
      [citizenAccountId, status, this.clock(), officerId, note],
    );
    await this.audit.append({
      action: status === 'verified' ? 'citizen.verified' : 'citizen.verification-rejected',
      subjectType: 'account', subjectId: citizenAccountId, outcome: 'allowed',
      actorAccountId: officerId, actorRole: 'staff',
      afterState: { status, ...(note === null ? {} : { note }) },
    });
  }

  private async notify(accountId: string, title: string, body: string): Promise<void> {
    await this.db.query(
      `insert into notifications (account_id, type, title, body) values ($1, 'account-update', $2, $3)`,
      [accountId, title, body],
    );
  }

  private async checked(image: IdImage): Promise<
    | { ok: true; bytes: Buffer; type: string }
    | { ok: false; reason: 'invalid-file' | 'infected'; detail: string }
  > {
    const inspection = inspect(image.bytes, image.fileName, MAX_ID_BYTES);
    if (!inspection.ok) return { ok: false, reason: 'invalid-file', detail: inspection.failure.detail };
    const format = inspection.inspection.format;
    if (format === 'application/pdf') {
      return { ok: false, reason: 'invalid-file', detail: 'Upload a photo of the ID (JPEG or PNG), not a PDF.' };
    }
    // Scrubbed before it is scanned or stored: a phone photo carries where it was taken.
    const scrubbed = scrub(image.bytes, format);
    const verdict = await this.scanner.scan(scrubbed.bytes);
    if (verdict.verdict === 'infected') {
      return { ok: false, reason: 'infected', detail: 'This file failed a malware check. Choose a different photo.' };
    }
    return { ok: true, bytes: scrubbed.bytes, type: format };
  }
}
