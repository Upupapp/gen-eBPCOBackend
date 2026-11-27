import { createHash } from 'node:crypto';

import { SqlClient } from '../../../persistence/sql-client';
import { ShortCache } from './short-cache';

/**
 * Live updates (owner request 2026-11-15): every open screen on the Admin
 * Portal, the Citizen Portal and the app asks about once a second whether
 * anything it shows has changed, and fetches its data again only when the
 * answer is yes.
 *
 * `t` holds one fingerprint per topic and `v` one for all of them. Equal
 * strings mean nothing changed. They are digests, so a client compares them
 * and never reads anything into them.
 */
export interface ChangeCheck {
  readonly v: string;
  readonly t: Readonly<Record<string, string>>;
}

/**
 * The Admin Portal's topics. `notifications` is the asking officer's own
 * inbox; `settings` is the LGU's settings and files (docs/LGU-SETTINGS.md), so
 * an open portal picks up a new seal, name or colour.
 */
const STAFF_TOPICS = ['applications', 'payments', 'notifications', 'citizens', 'records', 'businesses', 'settings'] as const;

/** A citizen's topics, every one of them about their own records only. */
const CITIZEN_TOPICS = ['applications', 'payments', 'notifications', 'account'] as const;

/** How long one answer serves. Screens ask every second, so a burst becomes one query. */
const KEEP_MS = 500;

// ── The fingerprints ───────────────────────────────────────────────────────
//
// Read from the DATABASE, never from a count of requests this process served:
// an officer's move, a citizen's upload, a scheduled job marking a payment
// overdue and the GCash checkout page (a public GET that writes) all change the
// same tables, and only the tables see all four.

/**
 * A table's fingerprint: how many rows it holds, and the sum of their `xmin`.
 *
 * `xmin` is the id of the transaction that wrote a row's current version, and
 * PostgreSQL gives every insert and every update a new one; a delete changes
 * the count. So the pair moves with any committed write, whichever code path
 * made it -- including the many that set no timestamp (`documents` has no
 * updated_at at all, and a photo, a verified contact or a sign-in leaves
 * accounts.updated_at as it was).
 *
 * Not max(updated_at): now() is when a transaction STARTED, so a slow write
 * that commits after a quicker, later one adds a time older than the maximum
 * already reported, and that change is never seen.
 *
 * One pass over the table, the pass count(*) makes anyway. Freezing keeps a
 * row's xmin, so VACUUM does not move it.
 */
const tally = (table: string, where?: string): string =>
  `(select count(*) || '.' || coalesce(sum(xmin::text::bigint), 0) from ${table}${where === undefined ? '' : ` where ${where}`})`;

const topic = (...tallies: string[]): string => `concat_ws('|', ${tallies.join(', ')})`;

/**
 * When the newest notice came, to the microsecond. With the counts beside it,
 * a notice arriving, being read or being resolved each move the fingerprint,
 * and the push dispatcher stamping `dispatched_at` does not -- a refetch for
 * that would show the reader nothing new.
 */
const NEWEST = 'coalesce(floor(extract(epoch from max(created_at)) * 1000000)::bigint, 0)';

/**
 * What the Admin Portal shows, by topic. Shared by every officer: a fingerprint
 * says only THAT something changed, and an officer whose access does not reach
 * it refetches the same list.
 */
const STAFF_SHARED = `
  ${topic(
    // The application and everything that hangs off it. Its history
    // (application_transitions) is left out on purpose: the lifecycle triggers
    // on `applications` are its only writers, and they write the application
    // row in the same statement, so that row's xmin already moves.
    tally('applications'), tally('documents'), tally('evaluations'), tally('inspections'),
    tally('letters_of_instruction'), tally('instruction_items'), tally('application_notes'),
    tally('application_assignments'), tally('generated_permits'), tally('permit_releases'),
    tally('permit_deliveries'),
  )} as applications,
  ${topic(
    tally('assessments'), tally('assessment_lines'), tally('orders_of_payment'), tally('payments'),
    tally('gcash_checkouts'),
  )} as payments,
  ${topic(tally('accounts', "kind = 'applicant'"), tally('applicants'), tally('contact_verifications'))} as citizens,
  ${topic(
    tally('record_imports'), tally('record_claims'), tally('record_match_dismissals'),
    // Holders, and the permits and businesses an import brought in (linking
    // one to a citizen moves it to their applicant record).
    tally('applicants', 'record_holder'), tally('applications', 'import_id is not null'),
    tally('businesses', 'import_id is not null'),
  )} as records,
  ${topic(tally('businesses'))} as businesses,
  ${topic(tally('lgu_settings'), tally('lgu_files'))} as settings`;

/** The asking officer's own notices: how many, how many unread, and the newest. */
const STAFF_INBOX = `(select concat_ws('.', count(*), count(*) filter (where read_at is null), ${NEWEST})
     from staff_notifications where account_id = $1)`;

/** Rows hanging off one of the citizen's own applications. */
const OF_MINE = 'application_id = any(array(select id from mine))';

/**
 * A citizen's own records and nothing else, all reached through their account
 * id. Only what the citizen's own screens read: evaluations, inspections,
 * notes and assignments are the office's working papers and are left out, so
 * an officer's note never shows on a citizen's screen even as a refetch.
 */
const CITIZEN = `
  with mine as materialized (
    select a.id, a.xmin::text::bigint as x
      from applications a
     where a.applicant_id = (select id from applicants where account_id = $1)
  ), letters as materialized (
    select l.id, l.xmin::text::bigint as x
      from letters_of_instruction l
     where l.${OF_MINE}
  )
  select
    ${topic(
      // Filed and earlier (imported) permits alike: both are theirs once
      // linked, and linking moves the application onto their applicant record.
      "(select count(*) || '.' || coalesce(sum(x), 0) from mine)",
      tally('documents', `${OF_MINE} and deleted_at is null`),
      "(select count(*) || '.' || coalesce(sum(x), 0) from letters)",
      tally('instruction_items', 'letter_id = any(array(select id from letters))'),
      tally('generated_permits', OF_MINE), tally('permit_releases', OF_MINE),
      tally('permit_deliveries', OF_MINE), tally('record_claims', 'account_id = $1'),
    )} as applications,
    ${topic(tally('orders_of_payment', OF_MINE), tally('payments', OF_MINE), tally('gcash_checkouts', OF_MINE))} as payments,
    (select concat_ws('.', count(*), count(*) filter (where read_at is null),
                      count(*) filter (where resolved_at is null), ${NEWEST})
       from notifications where account_id = $1) as notifications,
    ${topic(
      tally('accounts', 'id = $1'), tally('applicants', 'account_id = $1'),
      tally('contact_verifications', 'account_id = $1'),
      // Their own businesses: a citizen's profile, and filed against.
      tally('businesses', 'owner_applicant_id = (select id from applicants where account_id = $1)'),
    )} as account`;

/** Sixteen base64url characters of SHA-256: 96 bits, and nothing a client can read back. */
const digest = (text: string): string => createHash('sha256').update(text).digest('base64url').slice(0, 16);

function answer(topics: readonly string[], raw: Readonly<Record<string, string>>): ChangeCheck {
  const t: Record<string, string> = {};
  const all: string[] = [];
  for (const name of topics) {
    const fingerprint = digest(`${name}:${column(raw, name)}`);
    t[name] = fingerprint;
    all.push(`${name}=${fingerprint}`);
  }
  return { v: digest(all.join('&')), t };
}

/**
 * The two answers behind `GET /staff/changes` and `GET /me/changes`.
 *
 * Cheap by construction: one round trip of small aggregates per answer, and
 * each answer kept for half a second -- the shared staff topics once for every
 * officer, an officer's inbox and a citizen's records per account. It only
 * reads: no audit entry and no row is written, however often it is asked.
 */
export class ChangeCheckService {
  private readonly shared: ShortCache<Record<string, string>>;
  private readonly inboxes: ShortCache<string>;
  private readonly citizens: ShortCache<ChangeCheck>;

  constructor(
    private readonly db: SqlClient,
    now: () => number = Date.now,
  ) {
    this.shared = new ShortCache(KEEP_MS, now);
    this.inboxes = new ShortCache(KEEP_MS, now);
    this.citizens = new ShortCache(KEEP_MS, now);
  }

  async forStaff(accountId: string): Promise<ChangeCheck> {
    let shared = this.shared.get('staff');
    let inbox = this.inboxes.get(accountId);
    if (shared === undefined && inbox === undefined) {
      // Both lapsed -- every poll of an officer working alone -- so one round
      // trip answers both.
      const row = this.row(`select ${STAFF_SHARED}, ${STAFF_INBOX} as notifications`, [accountId]);
      shared = this.shared.set('staff', row.then(({ notifications: _inbox, ...topics }) => topics));
      inbox = this.inboxes.set(accountId, row.then((both) => column(both, 'notifications')));
    } else {
      shared ??= this.shared.set('staff', this.row(`select ${STAFF_SHARED}`));
      inbox ??= this.inboxes.set(accountId, this.row(`select ${STAFF_INBOX} as notifications`, [accountId])
        .then((own) => column(own, 'notifications')));
    }
    const [topics, notifications] = await Promise.all([shared, inbox]);
    return answer(STAFF_TOPICS, { ...topics, notifications });
  }

  forCitizen(accountId: string): Promise<ChangeCheck> {
    return this.citizens.get(accountId)
      ?? this.citizens.set(accountId, this.row(CITIZEN, [accountId]).then((raw) => answer(CITIZEN_TOPICS, raw)));
  }

  private async row(sql: string, values?: readonly unknown[]): Promise<Record<string, string>> {
    const { rows } = await this.db.query<Record<string, string>>(sql, values);
    const row = rows[0];
    if (row === undefined) throw new Error('the change check returned no row');
    return row;
  }
}

function column(row: Readonly<Record<string, string>>, name: string): string {
  const value = row[name];
  // A missing column would digest to a constant and report "no change"
  // forever, which is the one failure a change check must never have.
  if (typeof value !== 'string') throw new Error(`the change check has no ${name} column`);
  return value;
}
