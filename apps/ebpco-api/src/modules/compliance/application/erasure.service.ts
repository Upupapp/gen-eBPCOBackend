import { SqlClient } from '../../../persistence/sql-client';
import { ObjectStore } from '../../documents/domain/object-store';
import { AuditService } from './audit.service';
// Constructed via DI from LifecycleModule (@Global()), the same way
// staff-payments.controller.ts already takes it, rather than this module
// importing ApplicationsModule outright — see lifecycle.module.ts's own
// doc comment for why that module chose @Global() to begin with.
import { LifecycleService } from '../../applications/application/lifecycle.service';

/**
 * "Delete my account", answered honestly.
 *
 * Two laws apply and they do not agree. RA 10173 §16(e) gives a data subject
 * the right to have their personal data erased. PD 1096 and the LGU's records
 * schedule require a building permit record to be kept — a permit is evidence
 * that a structure was authorised, and it outlives the applicant's relationship
 * with the LGU by decades.
 *
 * Both are true. The two ways of pretending otherwise are equally wrong: delete
 * the permit record on request and the LGU cannot show a structure was ever
 * authorised; refuse every request because "we keep records" and the right is
 * hollow.
 *
 * What this does instead:
 *
 * **Erases** everything whose reason for existing was the relationship — the
 * login, the contact details, the credentials, the notifications, the devices,
 * the sessions. None of that is required by any statute once the person has
 * gone.
 *
 * **Keeps** the permit record, and says so in the receipt: what remains, why,
 * and under which law. A data subject is entitled to know what survives their
 * request. RA 10173 §16(e) itself is conditional on there being no overriding
 * legal obligation, so naming the obligation is what makes the refusal lawful
 * rather than merely convenient.
 *
 * **Keeps the account row as an opaque key**, holding nothing. Deleting it
 * outright would break one of the two things the erasure is meant to preserve.
 * The audit chain hashes `actor_account_id` into every entry, so nulling it
 * invalidates every entry after — destroying the very evidence that the erasure
 * was carried out. And the permit record attributes each act to an account:
 * who uploaded a document, who submitted a payment. Dropping those references
 * leaves a record that cannot say who did what.
 *
 * That is pseudonymisation, not deletion, and calling it anything else would be
 * dishonest. What makes it a real erasure is that the row holds no personal
 * data afterwards — and migration 011 enforces that with a CHECK constraint, so
 * it is a property of the database rather than a promise from this file.
 *
 * **Never touches the audit chain.** Every entry is hash-linked to the one
 * before it. The chain records that the erasure happened, which is itself the
 * evidence the LGU needs to show it honoured the request.
 */

/**
 * The shape the contract declares for `DELETE /me`.
 *
 * `until` is null for everything here, and that is not laziness. A permit
 * record has no expiry the LGU can state today: the retention schedule is the
 * LGU's to publish (M-15/M-11), and putting a plausible date on it would be
 * inventing a commitment on their behalf that an applicant might rely on. Null
 * with a named legal basis is the honest answer — "for as long as this
 * instrument requires", not "for ever" and not "until a date we made up".
 */
export interface ErasureReceipt {
  readonly acceptedAt: string;
  /** What was actually removed. Named for a person to read, not table names. */
  readonly erasedCategories: readonly string[];
  readonly retainedCategories: ReadonlyArray<{
    readonly category: string;
    readonly basis: string;
    readonly until: string | null;
  }>;
  /** Row counts, so the receipt is evidence rather than a promise. Not part of the contract shape. */
  readonly counts: Readonly<Record<string, number>>;
}

export type ErasureResult =
  | { readonly ok: true; readonly receipt: ErasureReceipt }
  | { readonly ok: false; readonly reason: 'not-found' | 'staff-account'; readonly detail: string };

/**
 * What is deleted outright, children before parents.
 *
 * Every one of these is `account-lifetime` in the register: nothing statutory
 * requires keeping a way to reach or authenticate someone who has left. A test
 * cross-checks this list against the register, so a new account-lifetime table
 * added and forgotten here fails rather than quietly leaving personal data
 * behind after an erasure that reported success.
 */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

export const ERASE_IN_ORDER: ReadonlyArray<{ table: string; column: string }> = [
  // Live credentials first. A pending TOTP enrolment and an outstanding contact
  // challenge are both secrets belonging to somebody who has just asked to be
  // forgotten; leaving either behind is the worst thing an erasure can do.
  { table: 'totp_enrolments', column: 'account_id' },
  { table: 'contact_verification_challenges', column: 'account_id' },
  { table: 'contact_verifications', column: 'account_id' },
  { table: 'notification_deliveries', column: 'notification_id' },
  { table: 'notifications', column: 'account_id' },
  { table: 'notification_preferences', column: 'account_id' },
  { table: 'devices', column: 'account_id' },
  { table: 'refresh_tokens', column: 'account_id' },
  { table: 'password_reset_tickets', column: 'account_id' },
  { table: 'idempotency_keys', column: 'account_id' },
  { table: 'account_roles', column: 'account_id' },
  // Access assignments. `account-lifetime` in the register, so they go with the
  // account — and they must, because leaving an allow-list behind would keep a
  // record of which permit types a departed officer worked on, tied to their
  // account id, after an erasure that reported success.
  //
  // The GRANT rows naming them as `granted_by` are a different question and are
  // deliberately not here: those are accountability records about a staff
  // member's act, retained under NPC Circular 16-01, and erasing them would
  // remove the evidence of who gave somebody else authority.
  { table: 'staff_permit_access', column: 'account_id' },
  { table: 'staff_evaluation_stages', column: 'account_id' },
  { table: 'staff_access', column: 'account_id' },
  // Migration 069: what the citizen typed to claim an earlier record. The
  // record itself, if one was linked, is the Municipality's and stays.
  { table: 'record_claims', column: 'account_id' },
];

export class ErasureService {
  private readonly audit: AuditService;
  private readonly lifecycle: LifecycleService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    /**
     * Optional, and checked before every use: the unit specs construct this
     * service with no store, the same reason `audit` above is optional. A
     * photo left in the bucket after a successful-looking erasure is a real
     * gap, but it is a smaller harm than failing the erasure itself over a
     * store that is not configured — so a missing store is a case this
     * degrades around, not one it refuses on.
     */
    private readonly store?: ObjectStore,
    /**
     * Optional for the same reason `store` is: the unit specs construct this
     * service with none of its collaborators. Defaults to a fresh instance
     * over its own connection rather than sharing `tx` below, because it has
     * to run outside that transaction — see the cascade-cancel comment at
     * the end of `erase()` for why.
     */
    lifecycle?: LifecycleService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lifecycle = lifecycle ?? new LifecycleService(db, clock);
  }

  async erase(accountId: string): Promise<ErasureResult> {
    // Read outside the transaction below, deliberately: the object-store
    // delete that uses it also has to happen outside that transaction (see
    // the end of this method), and reading it in the same `for update` query
    // the transaction already runs is one round trip rather than two.
    let photoKeyToDelete: string | null = null;
    // Migration 067: the ID sent for account verification goes with the account.
    let idKeysToDelete: string[] = [];
    // Same reasoning, same moment: captured only on the branch below that
    // knows this erasure is genuinely happening, so a replay of an
    // already-erased account does not re-attempt a cascade the first call
    // already ran (or correctly didn't need to).
    let applicantIdToCascade: string | null = null;

    const outcome = await this.db.transaction<ErasureResult>(async (tx) => {
      const account = await tx.query<{
        kind: string; erased_at: Date | null; photo_key: string | null; email: string;
      }>(
        'select kind, erased_at, photo_key, email from accounts where id = $1 for update',
        [accountId],
      );
      const row = account.rows[0];
      if (row === undefined) return { ok: false, reason: 'not-found', detail: 'no such account' };

      if (row.kind === 'staff') {
        // An officer's account is not theirs to erase. Every decision they made
        // is attributed to it, and removing it would make the permit record
        // unable to say who approved what — which is the LGU's obligation, not
        // the officer's choice. Staff offboarding is a different process.
        return {
          ok: false,
          reason: 'staff-account',
          detail: 'A staff account cannot be erased on request: it attributes decisions on permit records. '
            + 'Disable it instead, through staff offboarding.',
        };
      }

      if (row.erased_at !== null) {
        // Idempotent rather than an error. Someone asking twice is asking for
        // reassurance, and answering "already done" with the receipt is the
        // right response to that.
        return { ok: true, receipt: await this.receiptFor(tx, accountId, row.erased_at) };
      }

      // Captured now, not in the outer scope's own read: this is the one
      // moment inside the lock that knows the erasure is really happening
      // rather than being refused or replayed, so it is the one moment an
      // already-erased account's already-null key cannot be mistaken for one
      // still pointing at real bytes.
      photoKeyToDelete = row.photo_key;
      const ids = await tx.query<{ id_front_key: string | null; id_back_key: string | null }>(
        `update applicants ap
            set id_type = null, id_number = null, id_front_key = null, id_front_content_type = null,
                id_back_key = null, id_back_content_type = null, verification_note = null
           from (select id_front_key, id_back_key from applicants where account_id = $1) old
          where ap.account_id = $1
          returning old.id_front_key, old.id_back_key`,
        [accountId],
      );
      idKeysToDelete = ids.rows.flatMap((r) => [r.id_front_key, r.id_back_key]).filter((k): k is string => k !== null);

      // A citizen without an applicant profile (never filed anything) has
      // no cascade to run; `applicants` is never touched by the deletes
      // below — the name and address on any permit record stay put, same as
      // `RETAINED` says — so this is just the join needed to find them.
      const applicant = await tx.query<{ id: string }>(
        'select id from applicants where account_id = $1', [accountId],
      );
      applicantIdToCascade = applicant.rows[0]?.id ?? null;

      const erased: Record<string, number> = {};

      // Deliveries first: they hang off notifications, which hang off the
      // account. Deleting the notifications first would orphan them.
      const deliveries = await tx.query(
        `delete from notification_deliveries
          where notification_id in (select id from notifications where account_id = $1)`,
        [accountId],
      );
      erased.notification_deliveries = deliveries.rowCount;

      for (const { table, column } of ERASE_IN_ORDER.slice(1)) {
        // The only interpolated SQL in this service, and the only place a table
        // name reaches a statement as text. The values come from the constant
        // above and nothing a caller sends, so this cannot be reached by input
        // today — the check is here because it is the SHAPE of an injection,
        // and a later change that derived this list from configuration or from
        // the register would make it one silently.
        if (!IDENTIFIER.test(table) || !IDENTIFIER.test(column)) {
          throw new Error(`refusing to build SQL from "${table}"."${column}"`);
        }
        const result = await tx.query(`delete from ${table} where ${column} = $1`, [accountId]);
        erased[table] = result.rowCount;
      }

      // `registration_email_challenges` is keyed by EMAIL, not `account_id`
      // — it exists for the window before an account is created, so it has
      // no account_id column to join ERASE_IN_ORDER's uniform shape at all.
      // Matched on the account's OWN current email, read above, before the
      // UPDATE below overwrites it with the erased placeholder — any live
      // or spent registration challenge for the address this citizen used
      // to sign up goes with the rest of their sign-in material.
      const registrationChallenges = await tx.query(
        'delete from registration_email_challenges where email = $1', [row.email],
      );
      erased.registration_email_challenges = registrationChallenges.rowCount;

      const erasedAt = this.clock();

      // GCash checkouts (071) are payment records, kept as `payments` are
      // (RETAINED). What on them is the person's is the link to the checkout
      // page, a secret like a refresh token: cleared (migration 073). One still
      // open is closed as Cancelled, as nobody is left to pay it.
      const checkouts = await tx.query(
        `update gcash_checkouts
            set token_hash = null,
                status = case when status = 'Pending' then 'Cancelled' else status end,
                completed_at = coalesce(completed_at, $2)
          where created_by = $1 and token_hash is not null`,
        [accountId, erasedAt],
      );
      erased.gcash_checkout_links = checkouts.rowCount;

      // The row survives as an opaque key. Every personal field is cleared, the
      // account is disabled, and the verifier is replaced with a value that is
      // not a verifier — an erased account that could still be signed into is
      // not erased. Migration 011's CHECK constraint refuses this UPDATE if any
      // of it is left out.
      const cleared = await tx.query(
        `update accounts
            set email = $2,
                email_normalised = $2,
                mobile_number = null,
                totp_secret_encrypted = null,
                password_hash = 'erased',
                photo_key = null,
                photo_content_type = null,
                disabled_at = coalesce(disabled_at, $3),
                erased_at = $3,
                updated_at = $3
          where id = $1`,
        [accountId, `erased-${accountId}@erased.invalid`, erasedAt],
      );
      erased.accounts_pseudonymised = cleared.rowCount;

      // The chain records that this happened, and is itself never erased. It is
      // the evidence the LGU needs to show the request was honoured — and the
      // entry deliberately carries no personal data beyond the id that no longer
      // resolves to anything.
      await this.audit.append({
        action: 'account.erased',
        subjectType: 'account',
        subjectId: accountId,
        outcome: 'allowed',
        afterState: { erased },
      }, tx);

      return {
        ok: true,
        receipt: {
          acceptedAt: erasedAt.toISOString(),
          erasedCategories: ERASED_CATEGORIES,
          retainedCategories: RETAINED,
          counts: erased,
        },
      };
    });

    // Outside the transaction, deliberately: an object-store delete is not a
    // database operation the transaction can roll back, and best-effort here
    // means best-effort — a bucket that is briefly unreachable must not turn
    // a completed, committed erasure into a failed request. An object left
    // behind this way is an orphaned key nothing references any more, not a
    // disclosure: `GET /me/photo` below refuses the instant `photo_key` is
    // null, which this transaction has already committed by the time this line runs.
    for (const key of idKeysToDelete) {
      await this.store?.delete(key).catch(() => undefined);
    }
    if (photoKeyToDelete !== null && this.store !== undefined) {
      await this.store.delete(photoKeyToDelete).catch(() => undefined);
    }

    // Also outside the transaction, and for the same reason: `transition()`
    // runs its own, on its own connection, and nesting it inside the one
    // above would let a cascade-cancel outlive a rolled-back erasure — an
    // application withdrawn on behalf of a citizen whose erasure never
    // actually committed. The account being gone is the one part of this
    // that must be atomic; an application still catching up a moment later
    // is the same order of gap as the photo above, not a new kind of one.
    //
    // Not folded into `outcome.receipt.counts`: this runs after the audit
    // entry those counts come from has already been written and hashed into
    // the chain, so there is nowhere left to record a count that a REPLAY of
    // this same request (the "asking twice" branch above, which never
    // reaches this line) could also reproduce byte-for-byte. Each
    // cancellation gets its own `application.transitioned` audit entry via
    // `transition()` itself — the paper trail exists, just on the
    // application's own timeline rather than duplicated onto this receipt.
    if (applicantIdToCascade !== null && outcome.ok) {
      await this.cancelInProgress(applicantIdToCascade, accountId);
    }

    return outcome;
  }

  /**
   * Withdraws, on the erased citizen's behalf, every application they can no
   * longer act on themselves — because the account that could click "Cancel"
   * does not exist any more. An application still moving through evaluation
   * with nobody left to answer a Letter of Instruction or attend to it is not
   * "retained" the way `RETAINED` below means it (the record, kept because
   * PD 1096 requires it); it is simply stuck, which is the bug this method
   * exists to close.
   *
   * Reaches exactly as far as the applicant themselves ever could while their
   * account was live — Draft, Submitted, Received, Revision Required (ADR
   * 0007 / decision E-4) — and deliberately no further. `caller.kind:
   * 'applicant'` is what enforces that boundary: `Assessed -> Cancelled`
   * stays `actors: ['staff']` in the transition table, so an assessed
   * application is refused here exactly as it would refuse the citizen
   * themselves, and is left for an officer to close — an Order of Payment is
   * an immutable financial instrument, and erasure grants no shortcut around
   * that. A status with no route to Cancelled at all (Document Verification,
   * Under Evaluation) is refused the same way, for the same reason: this is
   * the ordinary transition engine, not a bypass of it.
   *
   * Best-effort per application, same as the payment-proof follow-on
   * transition in applicant-write.controller.ts: one refused move must not
   * stop the rest, and none of it can turn an already-completed erasure into
   * a failure the caller reads as "that didn't work".
   */
  private async cancelInProgress(applicantId: string, erasedAccountId: string): Promise<void> {
    const open = await this.db.query<{ id: string }>(
      `select id from applications
        where applicant_id = $1
          and lifecycle_status not in ('Completed', 'Rejected', 'Cancelled', 'Expired')`,
      [applicantId],
    );

    const caller = { accountId: erasedAccountId, kind: 'applicant' as const, scopes: ['applications:write'] };
    for (const { id } of open.rows) {
      await this.lifecycle.transition({
        applicationId: id,
        caller,
        to: 'Cancelled',
        remarks: "Cancelled: the applicant's account was erased at their request (RA 10173 s.16(e)) "
          + 'before this application was resolved.',
      });
    }
  }

  /** The receipt for an account already erased, so a repeated request is answerable. */
  private async receiptFor(tx: SqlClient, accountId: string, erasedAt: Date): Promise<ErasureReceipt> {
    const entry = await tx.query<{ after_state: { erased: Record<string, number> } | null }>(
      `select after_state from audit_events
        where action = 'account.erased' and subject_id = $1
        order by sequence desc limit 1`,
      [accountId],
    );
    return {
      acceptedAt: erasedAt.toISOString(),
      erasedCategories: ERASED_CATEGORIES,
      retainedCategories: RETAINED,
      counts: entry.rows[0]?.after_state?.erased ?? {},
    };
  }
}

/**
 * What survives an erasure, and why.
 *
 * Returned to the data subject verbatim. RA 10173 §16(e) is conditional on
 * there being no overriding legal obligation, so naming the obligation is what
 * makes keeping the record lawful rather than merely convenient — and a person
 * is entitled to know what remains.
 */
const ERASED_CATEGORIES: readonly string[] = [
  'Your sign-in details: email address, mobile number and password',
  'Your notifications and their delivery history',
  'Your registered devices and push tokens',
  'Your active sessions, so you are signed out everywhere',
  'Any pending password-reset tickets',
  'The links to any GCash checkout you started (the payment records stay, as below)',
];

const RETAINED: ReadonlyArray<{ category: string; basis: string; until: string | null }> = [
  {
    category: 'Your permit applications, the permits issued, and the name and address on them',
    basis: 'PD 1096 (National Building Code) and the LGU records schedule. A permit is the evidence '
      + 'that a structure was lawfully authorised, and it has to outlast your account.',
    until: null,
  },
  {
    category: 'Payments, Orders of Payment and Official Receipt numbers',
    basis: 'RA 7160 local treasury accounting and COA audit requirements.',
    until: null,
  },
  {
    category: 'The tamper-evident audit trail of actions taken on your applications',
    basis: 'NPC Circular 16-01 accountability. Each entry is hash-linked to the one before it; '
      + 'removing one would break the chain, and a broken chain cannot be told apart from a forged one. '
      + 'This includes an entry recording that your erasure request was carried out.',
    until: null,
  },
];
