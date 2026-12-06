import { randomUUID } from 'node:crypto';

import { AccountRepository, ApplicantProfile, normaliseEmail } from '../application/account.repository';
import { Account, StaffRole } from '../domain/account';
import { SqlClient } from '../../../persistence/sql-client';

interface AccountRow {
  id: string;
  kind: 'applicant' | 'staff';
  email: string;
  password_hash: string;
  email_verified_at: Date | null;
  mobile_verified_at: Date | null;
  totp_secret_encrypted: Buffer | null;
  disabled_at: Date | null;
  created_at: Date;
  full_name: string | null;
  roles: string[] | null;
}

const SELECT = `
  select a.id, a.kind, a.email, a.password_hash, a.email_verified_at, a.mobile_verified_at,
         a.totp_secret_encrypted, a.disabled_at, a.created_at, a.full_name,
         coalesce(array_agg(r.role) filter (where r.role is not null), '{}') as roles
    from accounts a
    left join account_roles r on r.account_id = a.id
`;

/**
 * The PostgreSQL account store.
 *
 * Held to the same contract as the in-memory one by a shared test suite, so
 * "works in tests, fails in production" cannot happen quietly: any behaviour
 * one has and the other does not is a failing test rather than an incident.
 */
export class PostgresAccountRepository implements AccountRepository {
  constructor(private readonly db: SqlClient) {}

  async findById(id: string): Promise<Account | null> {
    const result = await this.db.query<AccountRow>(`${SELECT} where a.id = $1 group by a.id`, [id]);
    return this.toAccount(result.rows[0]);
  }

  async findByEmail(email: string): Promise<Account | null> {
    const result = await this.db.query<AccountRow>(
      `${SELECT} where a.email_normalised = $1 group by a.id`,
      [normaliseEmail(email)],
    );
    return this.toAccount(result.rows[0]);
  }

  async save(account: Account, profile?: ApplicantProfile): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `insert into accounts (id, kind, email, email_normalised, password_hash,
                               mobile_number,
                               email_verified_at, mobile_verified_at, disabled_at, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (id) do update set
           email             = excluded.email,
           email_normalised  = excluded.email_normalised,
           password_hash     = excluded.password_hash,
           -- Only when one is supplied. An update that omits the profile must
           -- not blank a mobile number the account already verified.
           mobile_number     = coalesce(excluded.mobile_number, accounts.mobile_number),
           email_verified_at = excluded.email_verified_at,
           mobile_verified_at= excluded.mobile_verified_at,
           disabled_at       = excluded.disabled_at,
           updated_at        = now()`,
        [
          // Standards round (6 Dec 2026): the stored address is the
          // lower-cased one too, so it reads the same on every record.
          account.id, account.kind, normaliseEmail(account.email), normaliseEmail(account.email),
          account.passwordHash, profile?.mobileNumber ?? null,
          account.emailVerifiedAt, account.mobileVerifiedAt,
          account.disabledAt, account.createdAt,
        ],
      );

      // The applicant row, in the SAME transaction. An account without one
      // exists and cannot act: every applicant write path refuses it with
      // "This account has no applicant profile", and there is no route that
      // creates one afterwards.
      if (profile !== undefined) {
        await tx.query(
          // Every field the profile carries, not just the names. Writing a
          // subset would silently drop whatever the caller passed -- the
          // defect this service keeps finding in other people's code.
          //
          // COALESCE on the update half, and that is the important part.
          // Registration passes nulls for the address (it does not collect
          // one), so a plain `excluded.street` would ERASE a citizen's real
          // address the moment a second registration hit the same account.
          // Nulls here mean "not supplied by this caller", never "clear it";
          // clearing is PATCH /me's job, which writes the column directly.
          `insert into applicants (id, account_id, first_name, middle_name, last_name,
                                   street, barangay, city, province, postal_code,
                                   date_of_birth, sex, civil_status, nationality,
                                   registered_as, verification_status, suffix)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12, $13, $14, $15, $16, $17)
           on conflict (account_id) do update set
             first_name    = excluded.first_name,
             middle_name   = coalesce(excluded.middle_name,   applicants.middle_name),
             last_name     = excluded.last_name,
             suffix        = coalesce(excluded.suffix,        applicants.suffix),
             street        = coalesce(excluded.street,        applicants.street),
             barangay      = coalesce(excluded.barangay,      applicants.barangay),
             city          = coalesce(excluded.city,          applicants.city),
             province      = coalesce(excluded.province,      applicants.province),
             postal_code   = coalesce(excluded.postal_code,   applicants.postal_code),
             date_of_birth = coalesce(excluded.date_of_birth, applicants.date_of_birth),
             sex           = coalesce(excluded.sex,           applicants.sex),
             civil_status  = coalesce(excluded.civil_status,  applicants.civil_status),
             nationality   = coalesce(excluded.nationality,   applicants.nationality)`,
          [randomUUID(), account.id, profile.firstName, profile.middleName, profile.lastName,
           profile.street, profile.barangay, profile.city, profile.province, profile.postalCode,
           profile.dateOfBirth, profile.sex, profile.civilStatus, profile.nationality,
           // Migration 067: on the insert only -- the conflict branch above
           // leaves both alone, so a later save never un-verifies an account.
           profile.registeredAs ?? null, profile.awaitsVerification === true ? 'unsubmitted' : 'verified',
           profile.suffix ?? null],
        );
      }

      // Roles are replaced wholesale rather than diffed: the caller supplies the
      // complete set, and a diff would silently keep a role the caller dropped.
      await tx.query('delete from account_roles where account_id = $1', [account.id]);
      for (const role of account.roles) {
        await tx.query('insert into account_roles (account_id, role) values ($1, $2)', [account.id, role]);
      }

      // `contact_verifications` (migration 025) is what GET /me/contacts and
      // the Admin/User portals actually read — `accounts.email_verified_at`
      // alone is not enough, and a caller (registration, having already
      // spent a confirmed pre-account proof) that set only the account
      // column would leave every screen reading "Unverified" for an email
      // the account itself already considers verified. Same two facts
      // `ContactVerificationService.confirm()` writes, written here instead
      // of through a second OTP round-trip for a code already checked once.
      if (account.emailVerifiedAt !== null) {
        await tx.query(
          `insert into contact_verifications (account_id, channel, status, method, verified_at)
           values ($1, 'email', 'Verified', 'Email Verification Link', $2)
           on conflict (account_id, channel) do update
             set status = 'Verified', method = 'Email Verification Link', verified_at = excluded.verified_at`,
          [account.id, account.emailVerifiedAt],
        );
      }
    });
  }

  async recordSignIn(id: string, at: Date): Promise<void> {
    await this.db.query('update accounts set last_sign_in_at = $1 where id = $2', [at, id]);
  }

  async updatePasswordHash(id: string, passwordHash: string): Promise<void> {
    await this.db.query('update accounts set password_hash = $1, updated_at = now() where id = $2', [
      passwordHash,
      id,
    ]);
  }

  /**
   * The applicant row behind an account, joined to the mobile number the
   * account itself carries.
   *
   * Returns null for a staff account rather than throwing: "is this an
   * applicant" is a question the caller already answered by reading `kind`,
   * and a repository that throws on the other branch makes every caller wrap
   * it.
   */
  async accessLevelOf(accountId: string): Promise<'view' | 'view-edit' | null> {
    const result = await this.db.query<{ level: string }>(
      'select level from staff_access where account_id = $1', [accountId]);
    const level = result.rows[0]?.level;
    return level === 'view' || level === 'view-edit' ? level : null;
  }

  async profileOf(accountId: string): Promise<ApplicantProfile | null> {
    const result = await this.db.query<{
      first_name: string; middle_name: string | null; last_name: string; suffix: string | null;
      mobile_number: string | null; street: string | null; barangay: string | null;
      city: string | null; province: string | null; postal_code: string | null;
      date_of_birth: string | null; sex: string | null; civil_status: string | null;
      nationality: string | null;
    }>(
      `select ap.first_name, ap.middle_name, ap.last_name, ap.suffix, acc.mobile_number,
              ap.street, ap.barangay, ap.city, ap.province, ap.postal_code,
              to_char(ap.date_of_birth, 'YYYY-MM-DD') as date_of_birth, ap.sex, ap.civil_status, ap.nationality
         from applicants ap
         join accounts acc on acc.id = ap.account_id
        where ap.account_id = $1`,
      [accountId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      firstName: row.first_name,
      middleName: row.middle_name,
      lastName: row.last_name,
      suffix: row.suffix,
      street: row.street,
      barangay: row.barangay,
      city: row.city,
      province: row.province,
      postalCode: row.postal_code,
      mobileNumber: row.mobile_number,
      dateOfBirth: row.date_of_birth,
      // The check constraint is the real guarantee; this cast just states it.
      sex: row.sex as ApplicantProfile['sex'],
      civilStatus: row.civil_status as ApplicantProfile['civilStatus'],
      nationality: row.nationality,
    };
  }

  private toAccount(row: AccountRow | undefined): Account | null {
    if (row === undefined) return null;
    return {
      id: row.id,
      kind: row.kind,
      email: row.email,
      passwordHash: row.password_hash,
      roles: (row.roles ?? []) as StaffRole[],
      emailVerifiedAt: row.email_verified_at,
      fullName: row.full_name,
      mobileVerifiedAt: row.mobile_verified_at,
      // Decryption belongs to the key service, not here. Presence is what the
      // domain asks about; the value is fetched only when a code is verified.
      totpSecret: row.totp_secret_encrypted === null ? null : '[encrypted]',
      disabledAt: row.disabled_at,
      createdAt: row.created_at,
    };
  }
}
