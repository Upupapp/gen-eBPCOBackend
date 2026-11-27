import { SqlClient } from '../../../persistence/sql-client';
import { ChangeCheckService } from './change-check.service';

/**
 * The half-second memory and the one-round-trip rule, against a database that
 * counts what it is asked. The fingerprints themselves are proved against real
 * PostgreSQL in test/live-changes.e2e-spec.ts; this is about how often the
 * database is asked at all, which is what makes polling every second cheap.
 */

type Asked = 'staff+inbox' | 'staff' | 'inbox' | 'citizen';

class CountingDb implements SqlClient {
  readonly asked: Asked[] = [];
  staff: Record<string, string> = { applications: 'a1', payments: 'p1', citizens: 'c1', records: 'r1', businesses: 'b1', settings: 's1' };
  readonly inboxes = new Map<string, string>();
  citizen: Record<string, string> = { applications: 'a1', payments: 'p1', notifications: 'n1', account: 'x1' };
  failNext = false;
  private gate: Promise<void> = Promise.resolve();
  private release: (() => void) | null = null;

  /** Holds every answer until `open()`, so overlapping polls really overlap. */
  hold(): void {
    this.gate = new Promise<void>((resolve) => { this.release = () => resolve(); });
  }

  open(): void {
    this.release?.();
    this.gate = Promise.resolve();
  }

  async query<Row>(text: string, values: readonly unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> {
    const kind: Asked = text.includes('with mine')
      ? 'citizen'
      : text.includes(' as citizens')
        ? (text.includes('staff_notifications') ? 'staff+inbox' : 'staff')
        : 'inbox';
    this.asked.push(kind);
    await this.gate;
    if (this.failNext) {
      this.failNext = false;
      throw new Error('connection reset');
    }
    const inbox = this.inboxes.get(String(values[0])) ?? 'empty';
    const row = kind === 'citizen' ? this.citizen
      : kind === 'staff' ? this.staff
        : kind === 'inbox' ? { notifications: inbox }
          : { ...this.staff, notifications: inbox };
    return { rows: [row as unknown as Row], rowCount: 1 };
  }

  exec(): Promise<void> { return Promise.resolve(); }
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> { return fn(this); }
  close(): Promise<void> { return Promise.resolve(); }
}

const OFFICER = '0b8e8b8e-0000-4000-8000-000000000001';
const OTHER_OFFICER = '0b8e8b8e-0000-4000-8000-000000000002';
const CITIZEN = '0b8e8b8e-0000-4000-8000-000000000003';

let db: CountingDb;
let now: number;
let service: ChangeCheckService;

beforeEach(() => {
  db = new CountingDb();
  now = 1_000_000;
  service = new ChangeCheckService(db, () => now);
});

describe('the staff answer', () => {
  it('names the seven topics, and answers both halves in one round trip', async () => {
    const answer = await service.forStaff(OFFICER);

    expect(Object.keys(answer.t)).toEqual(
      ['applications', 'payments', 'notifications', 'citizens', 'records', 'businesses', 'settings']);
    expect(answer.v).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(Object.values(answer.t).every((value) => /^[A-Za-z0-9_-]{16}$/.test(value))).toBe(true);
    expect(db.asked).toEqual(['staff+inbox']);
  });

  it('answers from memory for half a second, then asks again', async () => {
    const first = await service.forStaff(OFFICER);
    now += 499;
    expect(await service.forStaff(OFFICER)).toEqual(first);
    expect(db.asked).toEqual(['staff+inbox']);

    now += 2;
    await service.forStaff(OFFICER);
    expect(db.asked).toEqual(['staff+inbox', 'staff+inbox']);
  });

  it('shares the topics between officers and asks only for the second officer’s inbox', async () => {
    db.inboxes.set(OFFICER, '3.1.100');
    db.inboxes.set(OTHER_OFFICER, '0.0.0');

    const mine = await service.forStaff(OFFICER);
    const theirs = await service.forStaff(OTHER_OFFICER);

    expect(db.asked).toEqual(['staff+inbox', 'inbox']);
    expect(theirs.t.applications).toBe(mine.t.applications);
    expect(theirs.t.notifications).not.toBe(mine.t.notifications);
    expect(theirs.v).not.toBe(mine.v);
  });

  it('moves one topic’s fingerprint, and v, when only that topic changed', async () => {
    const before = await service.forStaff(OFFICER);
    db.staff = { ...db.staff, payments: 'p2' };
    now += 501;
    const after = await service.forStaff(OFFICER);

    expect(after.t.payments).not.toBe(before.t.payments);
    expect(after.v).not.toBe(before.v);
    expect({ ...after.t, payments: null }).toEqual({ ...before.t, payments: null });
  });
});

describe('the citizen answer', () => {
  it('names the four topics', async () => {
    expect(Object.keys((await service.forCitizen(CITIZEN)).t))
      .toEqual(['applications', 'payments', 'notifications', 'account']);
  });

  it('collapses a burst of polls into one query, even while that query is still running', async () => {
    db.hold();
    const burst = Array.from({ length: 10 }, () => service.forCitizen(CITIZEN));
    db.open();
    const answers = await Promise.all(burst);

    expect(db.asked).toEqual(['citizen']);
    expect(new Set(answers.map((answer) => answer.v)).size).toBe(1);
  });

  it('keeps each citizen’s answer apart', async () => {
    await service.forCitizen(CITIZEN);
    await service.forCitizen(OFFICER);

    expect(db.asked).toEqual(['citizen', 'citizen']);
  });

  it('does not remember a failure: the next poll asks again', async () => {
    db.failNext = true;
    await expect(service.forCitizen(CITIZEN)).rejects.toThrow('connection reset');

    await expect(service.forCitizen(CITIZEN)).resolves.toMatchObject({ v: expect.any(String) });
    expect(db.asked).toEqual(['citizen', 'citizen']);
  });
});
