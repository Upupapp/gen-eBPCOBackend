import { SqlClient } from '../../../persistence/sql-client';
import { normalisePhMobile } from '../../../common/standards/phone';
import { sameLegalName } from '../../../common/standards/person-name';
import { AuditService } from '../../compliance/application/audit.service';
import { announceVerificationRequest } from './citizen-verification.service';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { wordingOf } from '../../lgu-settings/domain/lgu';

/**
 * The RA 10173 §16(d) right to have inaccurate personal data corrected.
 *
 * Not a settings screen. §16(d) is a statutory right, which is why the change
 * is audited and why a refusal has to say what is wrong rather than ignoring
 * the field it could not apply.
 *
 * ── What is rectifiable here, and what is not ─────────────────────────────
 *
 * NAME and MOBILE NUMBER. Both are things a citizen can simply have wrong on
 * the record, and neither authenticates anybody.
 *
 * EMAIL IS NOT, and its absence is deliberate. It is the sign-in identity: a
 * change is not a correction but a transfer of who can reach the account, and
 * doing it without proving the new address first would turn a rectification
 * route into account takeover. It needs the same request/confirm shape the
 * contact channels already have, which is a separate piece of work.
 *
 * A STAFF MEMBER'S NAME is not rectifiable here either. It is set by the office
 * on their access request and appears against their acts in the audit trail;
 * correcting it is an administrator's job, not self-service.
 */
export type RectificationResult =
  | {
    readonly ok: true; readonly mobileVerificationCleared: boolean;
    /**
     * What a self-service NAME change did to a verified account (migration
     * 067): 'pending' when an ID is on file for an officer to compare again,
     * 'unsubmitted' when there is none (an account verified at the counter or
     * before verification began), null when the verification was untouched.
     */
    readonly verificationReopened: 'pending' | 'unsubmitted' | null;
  }
  | { readonly ok: false; readonly reason: 'no-profile'; readonly detail: string };

export class RectificationService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
  }

  async rectify(options: {
    accountId: string;
    /**
     * True when an officer makes the correction from the Citizens screen
     * (with a stated reason, audited under their name). The officer is the
     * check, so a verified account stays verified -- that is how a typo in a
     * verified name is fixed. Self-service (PATCH /me) leaves it false.
     */
    byStaff?: boolean | undefined;
    // `| undefined` explicitly, not just optional: `exactOptionalPropertyTypes`
    // is on, and the caller spreads a parsed body whose absent fields are
    // present-and-undefined. Declaring what actually arrives beats making the
    // controller construct an object to satisfy a narrower signature.
    firstName?: string | undefined;
    middleName?: string | null | undefined;
    lastName?: string | undefined;
    /** Standards round (6 Dec 2026): its own part; null clears it. */
    suffix?: string | null | undefined;
    mobileNumber?: string | undefined;
    /**
     * Where the office writes about an application (migration 036).
     *
     * `null` is meaningful and distinct from absent: absent means "leave it
     * as it is", null means "I have no middle name" or "clear this". A
     * citizen who cannot clear a field they once entered wrongly has not been
     * given the §16(d) right, only half of it.
     */
    street?: string | null | undefined;
    barangay?: string | null | undefined;
    city?: string | null | undefined;
    province?: string | null | undefined;
    postalCode?: string | null | undefined;
  }): Promise<RectificationResult> {
    const { accountId } = options;

    return this.db.transaction(async (tx) => {
      const existing = await tx.query<{
        first_name: string; middle_name: string | null; last_name: string; suffix: string | null;
        mobile_number: string | null; verification_status: string; has_id: boolean;
      }>(
        `select ap.first_name, ap.middle_name, ap.last_name, ap.suffix, acc.mobile_number,
                ap.verification_status, (ap.id_front_key is not null) as has_id
           from applicants ap
           join accounts acc on acc.id = ap.account_id
          where ap.account_id = $1
          for update`,
        [accountId],
      );
      const before = existing.rows[0];
      if (before === undefined) {
        // Staff have no applicants row. Saying so plainly beats a silent
        // success that changes nothing.
        return {
          ok: false as const, reason: 'no-profile' as const,
          detail: 'This account has no applicant profile to correct.',
        };
      }

      const now = this.clock();

      // Absent means "leave it"; null means "clear it". `??` cannot express
      // that -- it treats null as absent -- so the presence of the KEY is what
      // decides, and the value is passed through untouched.
      const has = (name: string): boolean => Object.hasOwn(options, name)
        && (options as Record<string, unknown>)[name] !== undefined;

      const columns: Array<[string, unknown]> = [];
      const consider = (column: string, key: string, value: unknown): void => {
        if (has(key)) columns.push([column, value]);
      };
      consider('first_name', 'firstName', options.firstName);
      consider('middle_name', 'middleName', options.middleName);
      consider('last_name', 'lastName', options.lastName);
      consider('suffix', 'suffix', options.suffix);
      consider('street', 'street', options.street);
      consider('barangay', 'barangay', options.barangay);
      consider('city', 'city', options.city);
      consider('province', 'province', options.province);
      consider('postal_code', 'postalCode', options.postalCode);

      if (columns.length > 0) {
        // Column names come from the fixed list above, never from the request,
        // so this cannot become an injection point no matter what a caller
        // sends. The VALUES are always bound.
        const assignments = columns
          .map(([column], index) => `${column} = $${index + 1}`)
          .join(', ');
        await tx.query(
          `update applicants set ${assignments}, updated_at = $${columns.length + 1}
            where account_id = $${columns.length + 2}`,
          [...columns.map(([, value]) => value), now, accountId],
        );
      }

      // ── A new name on a verified account is checked again ────────────────
      //
      // Verification (migration 067) is an officer comparing a government ID
      // with THIS name, and filing is gated on it. A citizen verified as one
      // person who renames the account to another would otherwise keep filing
      // as verified under a name no officer ever checked -- the same reason
      // changing the number un-verifies the number below. Self-service only:
      // an officer correcting a typo from the Citizens screen is the check.
      //
      // Only a MEANINGFUL change reopens it (sameLegalName): case, spacing,
      // accents (ñ = n), periods, "Ma." for Maria, or the same words re-sent
      // in other parts ("Dela Cruz Jr." -> "Dela Cruz" + "Jr.") are the name
      // the officer already checked. A word added, changed or removed, the
      // suffix included, is a legal-name change the ID must show.
      const pick = (key: 'firstName' | 'middleName' | 'lastName' | 'suffix', previous: string | null) =>
        (has(key) ? options[key] : previous);
      const nameChanged = !sameLegalName(
        { first: before.first_name, middle: before.middle_name, last: before.last_name, suffix: before.suffix },
        {
          first: pick('firstName', before.first_name), middle: pick('middleName', before.middle_name),
          last: pick('lastName', before.last_name), suffix: pick('suffix', before.suffix),
        },
      );
      let verificationReopened: 'pending' | 'unsubmitted' | null = null;
      if (options.byStaff !== true && nameChanged && before.verification_status === 'verified') {
        verificationReopened = before.has_id ? 'pending' : 'unsubmitted';
        await tx.query(
          `update applicants
              set verification_status = $2::text,
                  verification_submitted_at = case when $2::text = 'pending' then $3::timestamptz end,
                  verification_decided_at = null, verification_decided_by = null, verification_note = null
            where account_id = $1`,
          [accountId, verificationReopened, now],
        );
        await this.audit.append({
          action: 'account.verification-reopened',
          subjectType: 'account',
          subjectId: accountId,
          outcome: 'allowed',
          actorAccountId: accountId,
          actorRole: 'applicant',
          // No names: the same rule as profile.rectified below.
          afterState: { reason: 'name-changed', status: verificationReopened },
        }, tx);
        const lgu = wordingOf(await new LguSettingsService(this.db).current(tx));
        await tx.query(
          `insert into notifications (account_id, type, title, body) values ($1, 'account-update', $2, $3)`,
          [accountId, 'Your account needs to be verified again',
            verificationReopened === 'pending'
              ? `You changed your name, so ${lgu.theLgu} will compare it with your ID again. `
                + 'You can submit applications once it is verified.'
              : 'You changed your name. Upload a valid government ID under Profile > Account verification '
                + `so ${lgu.theLgu} can verify it; you can submit applications once it is verified.`],
        );
        if (verificationReopened === 'pending') {
          const newName = `${(options.firstName ?? before.first_name).trim()} `
            + `${(options.lastName ?? before.last_name).trim()}`;
          await announceVerificationRequest(tx, newName.trim() || 'A citizen', 'name-changed');
        }
      }

      // ── Changing the number un-verifies it ────────────────────────────────
      //
      // The verification belonged to the OLD number: a code was sent there and
      // answered from there. Carrying `mobile_verified_at` across to a new
      // number would assert that somebody proved control of a number nobody
      // ever sent anything to — and since the mobile channel is the second
      // factor for contact, that is a verified flag standing over an unproven
      // destination.
      //
      // Pending challenges go too. One outstanding against the old number
      // would otherwise be confirmable afterwards and would verify the NEW one.
      // Compared as numbers, not as text: the same number sent back in the
      // stored 09XXXXXXXXX shape after it was kept as "+639..." is not a new
      // number and must not cost the citizen their verification.
      const changingNumber = options.mobileNumber !== undefined
        && normalisePhMobile(options.mobileNumber) !== normalisePhMobile(before.mobile_number);

      if (changingNumber) {
        await tx.query(
          `update accounts set mobile_number = $1, mobile_verified_at = null, updated_at = $2
            where id = $3`,
          [options.mobileNumber, now, accountId],
        );
        await tx.query(
          `delete from contact_verification_challenges
            where account_id = $1 and channel = 'mobile'`,
          [accountId],
        );
      } else if (options.mobileNumber !== undefined && options.mobileNumber !== before.mobile_number) {
        // The same number, stored in an older shape: rewritten as 09XXXXXXXXX,
        // its verification kept.
        await tx.query('update accounts set mobile_number = $1, updated_at = $2 where id = $3',
          [options.mobileNumber, now, accountId]);
      }

      // Audited because §16(d) is a right, and a controller has to be able to
      // evidence that it honoured one. The values are NOT in the entry: an
      // audit row naming the old and new number would re-create the personal
      // data the citizen just corrected, in a table that is deliberately
      // append-only and cannot be edited afterwards.
      // ON `tx`, not on the pool. Two reasons, and both bite.
      //
      // Correctness: an entry written outside this transaction survives a
      // rollback, claiming a correction that never happened -- the same rule
      // `remember()` states for idempotency keys.
      //
      // And it deadlocks. `append` defaults to `this.db`, which takes a SECOND
      // connection while this transaction holds one; against PGlite, which
      // serves a single connection, the request simply hangs until the test
      // times out. It looks like a slow query and is a self-inflicted wait.
      await this.audit.append({
        action: 'profile.rectified',
        subjectType: 'account',
        subjectId: accountId,
        outcome: 'allowed',
        actorAccountId: accountId,
      }, tx);

      return { ok: true as const, mobileVerificationCleared: changingNumber, verificationReopened };
    });
  }
}
