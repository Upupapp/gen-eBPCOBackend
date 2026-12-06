import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { ROLE_SCOPES } from '../../identity/domain/account';
import { Caller } from '../../applications/domain/application';
import { LifecycleStatus } from '../../applications/domain/lifecycle';
import { ZONING_CLEARANCE } from '../../applications/domain/teams';
import { FALLBACK_PREFIX, PERMIT_NUMBER_PREFIXES, PermitService } from './permit.service';
import { seedLguSettings } from '../../../../test/support/lgu-settings';

/** The two issuing offices as the sample preset (lgu-presets/sample) names them. */
const BUILDING_OFFICIAL_OFFICE = 'Office of the Building Official';
const ZONING_OFFICE = 'Zoning Office';

/**
 * The names migration 072 wrote into permits generated before an office was
 * recorded. Fixed in that migration, whatever the LGU's settings say.
 */
const MIGRATION_072_BUILDING_OFFICIAL_OFFICE = 'Office of the Building Official (Municipal Engineering Office)';
const MIGRATION_072_ZONING_OFFICE = 'Municipal Planning and Development Office (Zoning Administrator)';

const MIGRATIONS_DIR = join(__dirname, '../../../../db/migrations');
const NOW = new Date('2026-08-20T02:00:00Z');

let db: SqlClient;
let permits: PermitService;

const APPLICANT_ACCOUNT = randomUUID();
const OFFICIAL_ACCOUNT = randomUUID();
const RELEASING_ACCOUNT = randomUUID();
let applicantId: string;

const official: Caller = { accountId: OFFICIAL_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES['building-official'] };
const releasing: Caller = { accountId: RELEASING_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES['releasing-officer'] };

const EDGES: ReadonlyArray<readonly [LifecycleStatus, LifecycleStatus]> = [
  ['Submitted', 'Received'], ['Received', 'Document Verification'],
  ['Document Verification', 'Under Evaluation'], ['Under Evaluation', 'Assessed'],
  ['Assessed', 'Payment Submitted'], ['Payment Submitted', 'Payment Under Verification'],
  ['Payment Under Verification', 'Payment Verified'], ['Payment Verified', 'For Approval'],
  ['For Approval', 'Approved'], ['Approved', 'Permit Generated'],
  ['Permit Generated', 'Ready for Release'],
];

async function file(reference: string, target: LifecycleStatus, permitType = 'Fencing Permit'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,$2,$3,$4,'New','Submitted',now(),$5)`,
    [id, reference, applicantId, permitType, APPLICANT_ACCOUNT],
  );
  let current: LifecycleStatus = 'Submitted';
  while (current !== target) {
    const next = EDGES.find(([from]) => from === current)?.[1];
    if (next === undefined) throw new Error(`no route from ${current} to ${target}`);
    if (next === 'Payment Verified') await paid(id);
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
    current = next;
  }
  return id;
}

/**
 * The Order of Payment and the Paid payment an application past Payment
 * Verified has in life: a permit is generated only for a fee that is Paid
 * (18 Nov 2026).
 */
async function paid(applicationId: string): Promise<void> {
  const order = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
       architectural_centavos, structural_centavos, electrical_centavos, others_centavos, total_centavos,
       fee_schedule_version, assessed_by)
     values ($1,$2,$3,50000,120000,0,0,0,0,170000,'2026.1',$4)`,
    [order, applicationId, `OP-T-${order.slice(0, 8)}`, OFFICIAL_ACCOUNT],
  );
  await db.query(
    `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method,
                           status, submitted_by, verified_at, verified_by, official_receipt_number)
     values ($1,$2,'BT-1',170000,'Bank Transfer','Paid',$3,now(),$4,$5)`,
    [order, applicationId, APPLICANT_ACCOUNT, OFFICIAL_ACCOUNT, `OR-${order.slice(0, 8)}`],
  );
}

const SCOPE = 'Perimeter fence, 42 linear metres, hollow block on reinforced concrete footing';

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  await seedLguSettings(db);
  permits = new PermitService(db, () => NOW);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','a@x.ph','a@x.ph','scrypt$1$1$1$a$b'),
            ($2,'staff','official@lgu.gov.ph','official@lgu.gov.ph','scrypt$1$1$1$a$b'),
            ($3,'staff','releasing@lgu.gov.ph','releasing@lgu.gov.ph','scrypt$1$1$1$a$b')`,
    [APPLICANT_ACCOUNT, OFFICIAL_ACCOUNT, RELEASING_ACCOUNT],
  );
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT],
  );
});

afterEach(async () => {
  await db.close();
});

describe('a permit is generated only for an approved application', () => {
  it('refuses one that has not been approved', async () => {
    // The document would say the Building Official allowed something they
    // never saw.
    const id = await file('BP-1', 'Under Evaluation');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-approved');
    expect(result.detail).toContain('Under Evaluation');
  });

  it('issues one for an approved application', async () => {
    const id = await file('BP-1', 'Approved');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result.ok).toBe(true);
  });

  it('refuses a second permit for the same application', async () => {
    const id = await file('BP-1', 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    const again = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.reason).toBe('already-generated');
  });

  it('refuses a scope too vague to check on site', async () => {
    const id = await file('BP-1', 'Approved');

    const result = await permits.generate({ applicationId: id, officer: official, scope: 'fence', conditions: [] });

    expect(result.ok).toBe(false);
  });

  it('refuses an approved application whose payment was reversed after approval (18 Nov 2026)', async () => {
    // The cheque bounced after the Building Official approved: the
    // application is still Approved, and there is no money behind it.
    const id = await file('BP-1', 'Approved');
    await db.query(
      `update payments set status = 'Reversed', exception_reason = 'The cheque bounced.',
              exception_at = now(), exception_by = $2
        where application_id = $1`,
      [id, OFFICIAL_ACCOUNT],
    );

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result).toMatchObject({ ok: false, reason: 'not-paid' });
    if (!result.ok) expect(result.detail).toMatch(/pay the Order of Payment again/);
    expect((await db.query('select 1 from generated_permits where application_id = $1', [id])).rows).toHaveLength(0);
  });
});

describe('the LGU\'s own permit number format (docs/LGU-SETTINGS.md)', () => {
  it('numbers each prefix\'s series in it, and defaults the signatory to the one the settings name', async () => {
    await seedLguSettings(db, {
      shortCode: 'SOR',
      numberFormats: {
        permit: '{LGU}-{PREFIX}/{YY}/{SEQ:5}',
        application: 'APP/{LGU}/{YYYY}/{SEQ:7}',
        orderOfPayment: '{LGU}-OP-{YYYY}-{SEQ:4}',
      },
      signatories: {
        obo: { name: 'Engr. Ana Cruz', title: 'Building Official' },
        zoning: { name: '', title: 'Zoning Administrator' },
        fire: { name: '', title: 'Fire Marshal' },
        health: { name: '', title: 'Health Officer' },
        treasury: { name: '', title: 'Treasurer' },
        mayor: { name: '', title: 'Mayor' },
      },
    });
    const fence = await file('FP-F1', 'Approved', 'Fencing Permit');
    const fence2 = await file('FP-F2', 'Approved', 'Fencing Permit');
    const building = await file('BP-F1', 'Approved', 'Building Permit');
    const zoning = await file('ZLC-F1', 'Approved', ZONING_CLEARANCE);

    const numbers: string[] = [];
    for (const id of [fence, fence2, building, zoning]) {
      const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });
      if (!result.ok) throw new Error(result.detail);
      numbers.push(result.permitNumber);
    }
    expect(numbers).toEqual(['SOR-FP/26/00001', 'SOR-FP/26/00002', 'SOR-BP/26/00001', 'SOR-ZLC/26/00001']);

    const official_ = async (id: string) => (await db.query<{ approving_official: string | null }>(
      'select approving_official from generated_permits where application_id = $1', [id])).rows[0]?.approving_official;
    // The OBO's signatory for an OBO permit; the zoning office names none, so
    // the officer who generated it, as before (the fixture's officer has no name).
    expect(await official_(fence)).toBe('Engr. Ana Cruz');
    expect(await official_(zoning)).toBeNull();
  });
});

describe('the year in a permit number is the year in the Philippines', () => {
  it('numbers a permit issued early on 1 January (Manila) in the new year, not the old one', async () => {
    // 31 December 2026, 16:30 UTC is 00:30 on 1 January 2027 in Manila.
    const newYear = new PermitService(db, () => new Date('2026-12-31T16:30:00Z'));
    const id = await file('FP-NY', 'Approved', 'Fencing Permit');

    const result = await newYear.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    if (!result.ok) throw new Error(result.detail);
    expect(result.permitNumber).toMatch(/-2027-000001$/);
  });
});

describe('what a permit generated without its validity or office says (finding of 4 Nov 2026)', () => {
  const printed = async (id: string) => (await db.query<{ expires_on: string | null; approving_office: string | null }>(
    `select to_char(expires_on, 'YYYY-MM-DD') as expires_on, approving_office
       from generated_permits where application_id = $1`, [id])).rows[0];

  it('runs the type\'s validity from the day of issue, and names the office that issues it', async () => {
    // NOW is 20 August 2026, 10:00 in Manila.
    const fence = await file('FP-1', 'Approved', 'Fencing Permit');
    const building = await file('BP-1', 'Approved', 'Building Permit');
    const zoning = await file('ZLC-1', 'Approved', ZONING_CLEARANCE);

    for (const id of [fence, building, zoning]) {
      expect((await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] })).ok).toBe(true);
    }

    expect(await printed(fence)).toEqual({ expires_on: '2027-02-20', approving_office: BUILDING_OFFICIAL_OFFICE });
    expect(await printed(building)).toEqual({ expires_on: '2027-08-20', approving_office: BUILDING_OFFICIAL_OFFICE });
    expect(await printed(zoning)).toEqual({ expires_on: '2027-08-20', approving_office: ZONING_OFFICE });
  });

  it('gives no expiry to a type that has none, a Certificate of Occupancy', async () => {
    const id = await file('COO-1', 'Approved', 'Certificate of Occupancy');

    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(await printed(id)).toEqual({ expires_on: null, approving_office: BUILDING_OFFICIAL_OFFICE });
  });

  it('counts from the day of issue in Manila, not in UTC', async () => {
    // 31 August, 17:00 UTC is already 1 September in Manila.
    const late = new PermitService(db, () => new Date('2026-08-31T17:00:00Z'));
    const id = await file('FP-2', 'Approved', 'Fencing Permit');

    await late.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect((await printed(id))?.expires_on).toBe('2027-03-01');
  });

  it('keeps the validity and office the officer gave, and records what was saved', async () => {
    const id = await file('FP-3', 'Approved', 'Fencing Permit');

    await permits.generate({
      applicationId: id, officer: official, scope: SCOPE, conditions: [],
      expiresOn: '2027-12-31', approvingOffice: '  OBO Satellite Office  ',
    });
    const other = await file('FP-4', 'Approved', 'Fencing Permit');
    await permits.generate({
      applicationId: other, officer: official, scope: SCOPE, conditions: [], expiresOn: ' ', approvingOffice: '',
    });

    expect(await printed(id)).toEqual({ expires_on: '2027-12-31', approving_office: 'OBO Satellite Office' });
    // Blank is not given: the defaults apply.
    expect(await printed(other)).toEqual({ expires_on: '2027-02-20', approving_office: BUILDING_OFFICIAL_OFFICE });
    const audit = await db.query<{ after_state: { expiresOn: string; approvingOffice: string } }>(
      `select after_state from audit_events where action = 'permit.generated' and subject_id = $1`, [other]);
    expect(audit.rows[0]?.after_state).toMatchObject({ expiresOn: '2027-02-20', approvingOffice: BUILDING_OFFICIAL_OFFICE });
  });

  it('has a validity for every permit type the website gives one, and none for the rest', async () => {
    const types = await db.query<{ permit_type: string; validity_months: number | null }>(
      'select permit_type, validity_months from permit_types order by permit_type');

    expect(Object.fromEntries(types.rows.map((row) => [row.permit_type, row.validity_months]))).toEqual({
      'Architectural Permit': 12, 'Building Permit': 12, 'Business Permit': null, 'Certificate of Occupancy': null,
      'Civil / Structural Permit': 12, 'Demolition Permit': 6, 'Electrical Permit': 12, 'Electronics Permit': 12,
      'Excavation Permit': 6, 'FSEC for Building Permit (BFP)': null, 'FSIC for Occupancy Permit (BFP)': null,
      'Fencing Permit': 6, 'Interior Design Permit': 12, 'Mechanical Permit': 12, 'Plumbing Permit': 12,
      'Sanitary Permit': 12, 'Sign Permit': 12, 'Zoning / Locational Clearance': 12,
    });
  });
});

describe('migration 072: the permits generated without a validity or office', () => {
  it('fills only what is missing, by the same rule, and leaves imported records as their file gave them', async () => {
    const all = loadMigrations(MIGRATIONS_DIR);
    const old = await PgliteClient.create();
    try {
      await migrate(old, all.filter((m) => m.version < 72));
      const officer = randomUUID();
      const holder = randomUUID();
      await old.query(
        `insert into accounts (id, kind, email, email_normalised, password_hash)
         values ($1,'staff','bo@lgu.gov.ph','bo@lgu.gov.ph','scrypt$1$1$1$a$b'),
                ($2,'applicant','h@x.ph','h@x.ph','scrypt$1$1$1$a$b')`, [officer, holder]);
      const applicant = randomUUID();
      await old.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
        [applicant, holder]);
      const importId = randomUUID();
      await old.query(
        `insert into record_imports (id, ref, kind, file_name, created_by) values ($1,'IMP-1','permits','register.xlsx',$2)`,
        [importId, officer]);

      const issue = async (
        permitType: string, issuedAt: string,
        set: { expiresOn?: string; office?: string; imported?: boolean } = {},
      ): Promise<string> => {
        const id = randomUUID();
        await old.query(
          `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                     lifecycle_status, submitted_at, created_by, import_id)
           values ($1,$2,$3,$4,'New',$5,now(),$6,$7)`,
          [id, `R-${id.slice(0, 8)}`, applicant, permitType, set.imported ? 'Completed' : 'Submitted', officer,
           set.imported ? importId : null]);
        await old.query(
          `insert into generated_permits (application_id, permit_number, issued_date, scope, generated_by,
                                          expires_on, approving_official, approving_office)
           values ($1,$2,$3,$4,$5,$6,'Engr. Antonio Salvador',$7)`,
          [id, `X-${id.slice(0, 8)}`, issuedAt, SCOPE, officer, set.expiresOn ?? null, set.office ?? null]);
        return id;
      };

      const fence = await issue('Fencing Permit', '2026-10-20T03:00:00Z');
      const lateFence = await issue('Fencing Permit', '2026-08-31T17:00:00Z');
      const zoning = await issue(ZONING_CLEARANCE, '2026-10-01T02:00:00Z');
      const occupancy = await issue('Certificate of Occupancy', '2026-10-01T02:00:00Z');
      const set = await issue('Fencing Permit', '2026-10-20T03:00:00Z', { expiresOn: '2027-01-31', office: 'OBO San Jose' });
      const imported = await issue('Fencing Permit', '2019-03-14T16:00:00Z', { imported: true });
      const auditBefore = await old.query<{ n: number }>('select count(*)::int as n from audit_events');

      await migrate(old, all);

      const read = async (id: string) => (await old.query<{
        expires_on: string | null; approving_office: string | null; approving_official: string | null;
      }>(
        `select to_char(expires_on, 'YYYY-MM-DD') as expires_on, approving_office, approving_official
           from generated_permits where application_id = $1`, [id])).rows[0];
      expect(await read(fence)).toEqual({
        expires_on: '2027-04-20', approving_office: MIGRATION_072_BUILDING_OFFICIAL_OFFICE, approving_official: 'Engr. Antonio Salvador',
      });
      expect((await read(lateFence))?.expires_on).toBe('2027-03-01');
      expect(await read(zoning)).toMatchObject({ expires_on: '2027-10-01', approving_office: MIGRATION_072_ZONING_OFFICE });
      expect(await read(occupancy)).toMatchObject({ expires_on: null, approving_office: MIGRATION_072_BUILDING_OFFICIAL_OFFICE });
      expect(await read(set)).toMatchObject({ expires_on: '2027-01-31', approving_office: 'OBO San Jose' });
      expect(await read(imported)).toMatchObject({ expires_on: null, approving_office: null });
      // The audit chain is not touched.
      expect((await old.query<{ n: number }>('select count(*)::int as n from audit_events')).rows[0]?.n)
        .toBe(auditBefore.rows[0]?.n);
    } finally {
      await old.close();
    }
  });
});

type OwnerRow = { owner_name: string | null; owner_address: string | null; owner_contact: string | null };
const ownerOn = async (on: SqlClient, id: string): Promise<OwnerRow | undefined> => (await on.query<OwnerRow>(
  'select owner_name, owner_address, owner_contact from generated_permits where application_id = $1', [id])).rows[0];

describe('the owner a permit names, kept as issued (design review, 4 Nov 2026)', () => {
  const ISSUED: OwnerRow = {
    // The official name, "Barangay X" and the 0917 phone shape on a NEW permit
    // (owner decisions, 6 Dec 2026, migrations 080/082).
    owner_name: 'MARIA REYES SANTOS',
    owner_address: '12 Rizal St., Barangay Sabang, San Jose, Batangas',
    owner_contact: '0917 123 4567',
  };

  it('keeps the name, address and mobile number of the day it was generated, whatever the profile says later', async () => {
    await db.query(
      `update applicants set middle_name = 'Reyes', street = ' 12 Rizal St. ', barangay = 'Sabang',
                             city = 'San Jose', province = 'Batangas' where id = $1`, [applicantId]);
    await db.query(`update accounts set mobile_number = '09171234567' where id = $1`, [APPLICANT_ACCOUNT]);
    const id = await file('FP-OWNER-1', 'Approved');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result).toMatchObject({
      ok: true, ownerName: ISSUED.owner_name, ownerAddress: ISSUED.owner_address, ownerContact: ISSUED.owner_contact,
    });
    expect(await ownerOn(db, id)).toEqual(ISSUED);

    // The citizen edits the profile after the permit is issued.
    await db.query(`update applicants set first_name = 'Ana', street = '3 Mabini St.', barangay = 'Dagatan' where id = $1`,
      [applicantId]);
    await db.query(`update accounts set mobile_number = '09998887777' where id = $1`, [APPLICANT_ACCOUNT]);
    expect(await ownerOn(db, id)).toEqual(ISSUED);
  });

  it('records nothing for what was not on file, and keeps the owner out of the audit chain', async () => {
    const id = await file('FP-OWNER-2', 'Approved');

    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(await ownerOn(db, id)).toEqual({ owner_name: 'MARIA SANTOS', owner_address: null, owner_contact: null });
    const audit = await db.query<{ after_state: unknown }>(
      `select after_state from audit_events where action = 'permit.generated' and subject_id = $1`, [id]);
    expect(JSON.stringify(audit.rows[0]?.after_state)).not.toContain('Santos');
  });
});

describe('migration 073: the owner on the permits generated before it, and two requirement texts', () => {
  it('fills the owner from the profile as it stands, names an imported record\'s holder as written, and only once', async () => {
    const all = loadMigrations(MIGRATIONS_DIR);
    const old = await PgliteClient.create();
    try {
      await migrate(old, all.filter((m) => m.version < 73));
      const officer = randomUUID();
      const citizenAccount = randomUUID();
      const holderAccount = randomUUID();
      await old.query(
        `insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number)
         values ($1,'staff','bo@lgu.gov.ph','bo@lgu.gov.ph','scrypt$1$1$1$a$b',null),
                ($2,'applicant','c@x.ph','c@x.ph','scrypt$1$1$1$a$b','09171234567'),
                ($3,'applicant','h@records.ebpco.invalid','h@records.ebpco.invalid','scrypt$1$1$1$a$b',null)`,
        [officer, citizenAccount, holderAccount]);
      const citizen = randomUUID();
      const holder = randomUUID();
      await old.query(
        `insert into applicants (id, account_id, first_name, middle_name, last_name, street, barangay, city, province)
         values ($1,$2,'Maria','Reyes','Santos','12 Rizal St.','Sabang','San Jose','Batangas')`, [citizen, citizenAccount]);
      await old.query(
        `insert into applicants (id, account_id, first_name, middle_name, last_name, barangay, city, province,
                                 record_holder, holder_facts)
         values ($1,$2,'Jose','P.','Dela Cruz','Sabang','San Jose','Batangas',true,'{"suffix":"Jr.","mobile":"09180000001"}')`,
        [holder, holderAccount]);
      const importId = randomUUID();
      await old.query(
        `insert into record_imports (id, ref, kind, file_name, created_by) values ($1,'IMP-1','permits','register.xlsx',$2)`,
        [importId, officer]);

      const issue = async (imported: boolean): Promise<string> => {
        const id = randomUUID();
        // An imported record already linked to the citizen: it belongs to them, and names the holder.
        await old.query(
          `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                     lifecycle_status, submitted_at, created_by, import_id, record_holder_id, form)
           values ($1,$2,$3,'Fencing Permit','New',$4,now(),$5,$6,$7,$8)`,
          [id, `R-${id.slice(0, 8)}`, citizen, imported ? 'Completed' : 'Submitted', officer,
           imported ? importId : null, imported ? holder : null,
           JSON.stringify(imported ? { imported: { holderName: 'Jose P. Dela Cruz Jr.' } } : {})]);
        await old.query(
          `insert into generated_permits (application_id, permit_number, issued_date, scope, generated_by)
           values ($1,$2,'2026-10-20T03:00:00Z',$3,$4)`, [id, `X-${id.slice(0, 8)}`, SCOPE, officer]);
        return id;
      };
      const own = await issue(false);
      const imported = await issue(true);

      await migrate(old, all);

      const issued: OwnerRow = {
        owner_name: 'Maria Reyes Santos', owner_address: '12 Rizal St., Sabang, San Jose, Batangas', owner_contact: '09171234567',
      };
      expect(await ownerOn(old, own)).toEqual(issued);
      expect(await ownerOn(old, imported)).toEqual({
        owner_name: 'Jose P. Dela Cruz Jr.', owner_address: 'Sabang, San Jose, Batangas', owner_contact: '09180000001',
      });

      // Run again after the citizen edits the profile: only a missing value is filled, so nothing changes.
      await old.query(`update applicants set street = '3 Mabini St.' where id = $1`, [citizen]);
      await old.query(`update accounts set mobile_number = '09998887777' where id = $1`, [citizenAccount]);
      const backfill = /update generated_permits g[\s\S]*?;/.exec(all.find((m) => m.version === 73)!.sql)![0];
      await old.exec(backfill);
      expect(await ownerOn(old, own)).toEqual(issued);
    } finally {
      await old.close();
    }
  });

  it('drops "Only if applicable: " from the requirement texts and names the MPDO, not the MPDC', async () => {
    const rows = await db.query<{ code: string; application_action: string; description: string }>(
      `select code, application_action, description from document_requirements
        where permit_type = 'Building Permit'
          and code in ('bpnc-structural-design-analysis', 'bpnc-soil-analysis', 'addition-struct-plan', 'bpnc-zoning-locational')
        order by code`);

    expect(rows.rows.map((row) => [row.code, row.application_action, row.description])).toEqual([
      ['addition-struct-plan', 'Amendment',
        'When the added load needs structural computations, as the Office of the Building Official advises.'],
      ['bpnc-soil-analysis', 'New', 'When the structural design or the Building Official calls for it.'],
      ['bpnc-structural-design-analysis', 'New',
        'For structures that need structural computations, as the Office of the Building Official advises.'],
      ['bpnc-zoning-locational', 'New', 'Issued by MPDO.'],
    ]);
    const left = await db.query<{ n: number }>(
      `select count(*)::int as n from document_requirements
        where description like 'Only if applicable%' or description ~ 'MPDC'`);
    expect(left.rows[0]?.n).toBe(0);
  });
});

describe('the permit number', () => {
  it('says what kind of permit it is', async () => {
    // An applicant reads it aloud at a counter and writes it on a form. A
    // prefix makes a misfiled permit obvious; an opaque serial does not.
    const id = await file('BP-1', 'Approved', 'Fencing Permit');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result.ok && result.permitNumber).toMatch(/^FP-2026-\d{6}$/);
  });

  it('falls back rather than failing on a permit type it does not know', async () => {
    // A permit type the LGU adds must not stop a permit being issued. The type
    // has to exist in the reference table first — the foreign key is right, and
    // a fixture that bypassed it would be testing a database this does not run
    // against.
    await db.query(
      `insert into permit_types (permit_type, service_domain) values ('Signage','Business Permit')`,
    );
    const id = await file('BP-1', 'Approved', 'Signage');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result.ok && result.permitNumber.startsWith('PRM-')).toBe(true);
  });

  it('is never issued twice, even for two applications approved at once', async () => {
    // A duplicate permit number is not a display bug: it is two buildings whose
    // paperwork cannot be told apart.
    const ids = await Promise.all([
      file('BP-1', 'Approved'), file('BP-2', 'Approved'), file('BP-3', 'Approved'),
    ]);

    const results = await Promise.all(ids.map((id) =>
      permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] })));

    const numbers = results.filter((r) => r.ok).map((r) => (r as { permitNumber: string }).permitNumber);
    expect(numbers).toHaveLength(3);
    expect(new Set(numbers).size).toBe(3);
  });
});

describe('the counter behind the number', () => {
  it('does not reissue a number that already exists', async () => {
    // The defect the sample emitter exposed: counting rows and adding one
    // issued FP-2026-000002 into a fixture that already held FP-2026-000212.
    // A migrated or hand-corrected record is enough to break a count.
    const existing = await file('BP-0', 'Approved');
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, scope, conditions, generated_by)
       values ($1,'FP-2026-000212',$2,$3,'{}',$4)`,
      [existing, NOW, SCOPE, OFFICIAL_ACCOUNT],
    );
    await db.query(
      `insert into document_number_sequences (series, year, last_issued) values ('FP', 2026, 212)`,
    );
    const id = await file('BP-1', 'Approved');

    const result = await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    expect(result.ok && result.permitNumber).toBe('FP-2026-000213');
  });

  it('counts each permit type separately', async () => {
    // An LGU numbers its fencing permits and its new-construction permits
    // independently, and restarts both in January.
    const fence = await file('BP-1', 'Approved', 'Fencing Permit');
    const building = await file('BP-2', 'Approved', 'Building Permit');

    const first = await permits.generate({ applicationId: fence, officer: official, scope: SCOPE, conditions: [] });
    const second = await permits.generate({ applicationId: building, officer: official, scope: SCOPE, conditions: [] });

    expect(first.ok && first.permitNumber).toBe('FP-2026-000001');
    expect(second.ok && second.permitNumber).toBe('BP-2026-000001');
  });

  it('has a prefix for every permit type the LGU actually has', async () => {
    // The first version of the prefix table invented names the reference table
    // does not have, so every real application would have fallen through to the
    // generic prefix and nothing would have said so.
    const types = await db.query<{ permit_type: string }>('select permit_type from permit_types');

    const missing = types.rows
      .map((row) => row.permit_type)
      .filter((type) => PERMIT_NUMBER_PREFIXES[type] === undefined);

    expect(missing).toEqual([]);
  });

  it('gives each permit type a distinct prefix', () => {
    // Two types sharing one prefix makes two different permits look like the
    // same series, which is the thing the prefix exists to prevent.
    const prefixes = Object.values(PERMIT_NUMBER_PREFIXES);

    expect(new Set(prefixes).size).toBe(prefixes.length);
    expect(prefixes).not.toContain(FALLBACK_PREFIX);
  });
});

describe('the conditions on a permit', () => {
  it('are kept as a list, because each is a separate obligation', async () => {
    const id = await file('BP-1', 'Approved');

    await permits.generate({
      applicationId: id, officer: official, scope: SCOPE,
      conditions: ['Maintain a 1.5m setback.', 'Notify the OBO before backfilling.'],
    });

    const row = await db.query<{ conditions: string[] }>(
      'select conditions from generated_permits where application_id = $1', [id],
    );
    expect(row.rows[0]!.conditions).toHaveLength(2);
  });

  it('drop blank entries rather than printing an empty bullet', async () => {
    const id = await file('BP-1', 'Approved');

    await permits.generate({
      applicationId: id, officer: official, scope: SCOPE, conditions: ['Real condition.', '   ', ''],
    });

    const row = await db.query<{ conditions: string[] }>(
      'select conditions from generated_permits where application_id = $1', [id],
    );
    expect(row.rows[0]!.conditions).toEqual(['Real condition.']);
  });
});

describe('preparing a release', () => {
  it('refuses before a permit exists', async () => {
    const id = await file('BP-1', 'Approved');

    const result = await permits.prepareRelease({
      applicationId: id, officer: releasing,
      claimLocation: 'OBO, 2/F City Hall', officeHours: 'Mon-Fri 8-5', bringWithYou: ['One valid ID'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no-permit');
  });

  it('refuses a blank location, because the applicant has to travel to it', async () => {
    const id = await file('BP-1', 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    const result = await permits.prepareRelease({
      applicationId: id, officer: releasing, claimLocation: '  ', officeHours: 'Mon-Fri 8-5', bringWithYou: [],
    });

    expect(result.ok).toBe(false);
  });

  it('can be corrected without creating a second release', async () => {
    const id = await file('BP-1', 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });
    const details = {
      applicationId: id, officer: releasing, officeHours: 'Mon-Fri 8-5', bringWithYou: ['One valid ID'],
    };

    await permits.prepareRelease({ ...details, claimLocation: 'Ground floor' });
    await permits.prepareRelease({ ...details, claimLocation: 'Second floor, OBO' });

    const rows = await db.query<{ claim_location: string }>(
      'select claim_location from permit_releases where application_id = $1', [id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.claim_location).toBe('Second floor, OBO');
  });
});

describe('releasing the permit', () => {
  async function readyToRelease(reference: string): Promise<string> {
    const id = await file(reference, 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });
    await permits.prepareRelease({
      applicationId: id, officer: releasing, claimLocation: 'OBO, 2/F City Hall',
      officeHours: 'Mon-Fri 8-5', bringWithYou: ['One valid ID'],
    });
    await db.query(`update applications set lifecycle_status = 'Permit Generated' where id = $1`, [id]);
    await db.query(`update applications set lifecycle_status = 'Ready for Release' where id = $1`, [id]);
    return id;
  }

  it('records who collected it', async () => {
    // The only evidence of who holds the document.
    const id = await readyToRelease('BP-1');

    const result = await permits.release({
      applicationId: id, officer: releasing, claimantName: 'Maria Santos', method: 'Physical Claim',
    });

    expect(result.ok).toBe(true);
    const row = await db.query<{ claimant_name: string; releasing_officer: string }>(
      'select claimant_name, releasing_officer from permit_releases where application_id = $1', [id],
    );
    expect(row.rows[0]!.claimant_name).toBe('Maria Santos');
    expect(row.rows[0]!.releasing_officer).toBe(RELEASING_ACCOUNT);
  });

  it('refuses a nameless claimant', async () => {
    // "Authorized Representative" with no name is a permit handed to nobody in
    // particular.
    const id = await readyToRelease('BP-1');

    const result = await permits.release({
      applicationId: id, officer: releasing, claimantName: '', method: 'Authorized Representative',
    });

    expect(result.ok).toBe(false);
  });

  it('refuses a second release', async () => {
    // Two people holding what should be one document.
    const id = await readyToRelease('BP-1');
    await permits.release({
      applicationId: id, officer: releasing, claimantName: 'Maria Santos', method: 'Physical Claim',
    });

    const again = await permits.release({
      applicationId: id, officer: releasing, claimantName: 'Someone Else', method: 'Physical Claim',
    });

    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.reason).toBe('already-released');
  });

  it('refuses one that is not Ready for Release', async () => {
    const id = await file('BP-1', 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    const result = await permits.release({
      applicationId: id, officer: releasing, claimantName: 'Maria Santos', method: 'Physical Claim',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-ready');
  });
});

describe('the audit trail', () => {
  it('records generation and release, and nothing for a refusal', async () => {
    const refused = await file('BP-1', 'Under Evaluation');
    await permits.generate({ applicationId: refused, officer: official, scope: SCOPE, conditions: [] });

    const id = await file('BP-2', 'Approved');
    await permits.generate({ applicationId: id, officer: official, scope: SCOPE, conditions: [] });

    const actions = await db.query<{ action: string }>('select action from audit_events order by sequence');
    expect(actions.rows.map((r) => r.action)).toEqual(['permit.generated']);
  });
});
