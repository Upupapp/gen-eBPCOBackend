import { StructuredLogger } from '../logging/logger';
import { DrainState } from '../lifecycle/shutdown';
import { Job, JobRunner, RunOutcome } from './job-runner';
import { Scheduler } from './scheduler';
import { TenantRegistry } from '../../modules/tenancy/tenant-registry';
import { currentTenant } from '../../modules/tenancy/tenant-context';

/**
 * The tick, and the two things it must not do: overlap itself, and start work
 * while the instance is shutting down.
 */

const logger = (): StructuredLogger => new StructuredLogger('error', () => undefined);

function job(name: string): Job {
  return { name, leaseSeconds: 60, run: () => Promise.resolve('ok') };
}

function fakeRunner(onRun: (name: string) => Promise<void> = () => Promise.resolve()): JobRunner {
  return {
    runIfDue: async (candidate: Job): Promise<RunOutcome> => {
      await onRun(candidate.name);
      return { ran: true, name: candidate.name, detail: 'ok' };
    },
  } as unknown as JobRunner;
}

describe('one pass', () => {
  it('offers every job to the runner', async () => {
    const seen: string[] = [];
    const scheduler = new Scheduler(
      fakeRunner((name) => { seen.push(name); return Promise.resolve(); }),
      [job('a'), job('b'), job('c')],
      logger(),
      new DrainState(),
    );

    await scheduler.tick();

    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('runs them one at a time, not all at once', async () => {
    // These share a connection pool with requests an applicant is waiting on.
    // Four concurrent jobs on a pool of ten is a meaningful share of it, and
    // nothing here is urgent enough to justify that.
    let inFlight = 0;
    let peak = 0;
    const scheduler = new Scheduler(
      fakeRunner(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
      }),
      [job('a'), job('b'), job('c'), job('d')],
      logger(),
      new DrainState(),
    );

    await scheduler.tick();

    expect(peak).toBe(1);
  });
});

describe('a tick that overruns', () => {
  it('is not raced by the next one', async () => {
    // A tick that takes longer than its interval should be allowed to finish.
    // Two overlapping passes would offer every job twice, and the runner's
    // exclusion is across replicas rather than within one.
    let started = 0;
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });

    const scheduler = new Scheduler(
      fakeRunner(async () => { started += 1; await blocked; }),
      [job('a')],
      logger(),
      new DrainState(),
    );

    const first = scheduler.tick();
    await Promise.resolve();
    await scheduler.tick(); // should be skipped outright
    release();
    await first;

    expect(started).toBe(1);
  });
});

describe('while shutting down', () => {
  it('starts nothing new', async () => {
    // A job begun during the drain window would still be running when the
    // deadline fires and be killed mid-way — and its lease would then hold the
    // job for its full duration on every other replica too.
    const drain = new DrainState();
    drain.beginDraining();
    const seen: string[] = [];

    await new Scheduler(
      fakeRunner((name) => { seen.push(name); return Promise.resolve(); }),
      [job('a')],
      logger(),
      drain,
    ).tick();

    expect(seen).toEqual([]);
  });

  it('stops part-way through a pass rather than finishing it', async () => {
    const drain = new DrainState();
    const seen: string[] = [];

    await new Scheduler(
      fakeRunner((name) => {
        seen.push(name);
        drain.beginDraining();
        return Promise.resolve();
      }),
      [job('a'), job('b'), job('c')],
      logger(),
      drain,
    ).tick();

    expect(seen).toEqual(['a']);
  });
});

describe('the timer', () => {
  it('does not keep the process alive on its own', () => {
    // A service that will not exit because a timer is armed looks like a hung
    // shutdown, and an orchestrator resolves that with SIGKILL.
    const scheduler = new Scheduler(fakeRunner(), [job('a')], logger(), new DrainState(), 3600);

    scheduler.start();
    const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
    scheduler.stop();

    // `unref`'d timers are not reported as handles keeping the loop alive.
    expect(handles.filter((h) => h?.constructor?.name === 'Timeout')).toHaveLength(0);
  });

  it('starting twice arms one interval, so stop actually stops', async () => {
    // `stop()` only clears the handle it remembers. A second `start()` that
    // armed a second interval would leave one running for ever, and the leak is
    // silent — which is why the assertion is about what happens AFTER stop.
    //
    // The first version of this test asserted on ticks BEFORE stop and passed
    // with the guard removed, because the re-entrancy check was swallowing the
    // duplicate. It was measuring the wrong thing.
    jest.useFakeTimers();
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    try {
      const seen: string[] = [];
      const scheduler = new Scheduler(
        fakeRunner((name) => { seen.push(name); return Promise.resolve(); }),
        [job('a')], logger(), new DrainState(), 1,
      );

      scheduler.start();
      scheduler.start();
      scheduler.stop();

      for (let tick = 0; tick < 10; tick += 1) {
        jest.advanceTimersByTime(1_000);
        await flush();
      }

      expect(seen).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});

/**
 * With tenancy on, a tick is no longer one pass -- it is one pass PER
 * municipality, each inside that municipality's own async context so every
 * query the jobs make is scoped to its schema.
 */
function fakeRegistry(
  rows: { slug: string; status: string }[],
  enabled = true,
): TenantRegistry {
  return {
    enabled: () => Promise.resolve(enabled),
    all: () => Promise.resolve(
      rows.map((row, index) => ({
        id: `id-${index}`,
        slug: row.slug,
        schema: `lgu_${row.slug}`,
        displayName: row.slug,
        status: row.status,
        termEnd: null,
      })),
    ),
  } as unknown as TenantRegistry;
}

describe('one pass per tenant', () => {
  it('runs every job once for each tenant, inside that tenant', async () => {
    const seen: string[] = [];
    const scheduler = new Scheduler(
      fakeRunner((name) => {
        // The job sees the tenant, which is the whole point: its queries land
        // in that municipality's schema without the job knowing tenancy exists.
        seen.push(`${currentTenant()?.slug ?? 'none'}:${name}`);
        return Promise.resolve();
      }),
      [job('a'), job('b')],
      logger(),
      new DrainState(),
      15,
      fakeRegistry([{ slug: 'alpha', status: 'active' }, { slug: 'beta', status: 'active' }]),
    );

    await scheduler.tick();

    expect(seen).toEqual(['alpha:a', 'alpha:b', 'beta:a', 'beta:b']);
  });

  it('still runs suspended tenants', async () => {
    // Retention and audit verification are obligations under the LGU's own
    // data-protection duties. They do not pause because an invoice is late --
    // a suspended tenant loses traffic, not the deletion of records it is no
    // longer allowed to keep.
    const seen: string[] = [];
    const scheduler = new Scheduler(
      fakeRunner(() => { seen.push(currentTenant()?.slug ?? 'none'); return Promise.resolve(); }),
      [job('a')],
      logger(),
      new DrainState(),
      15,
      fakeRegistry([
        { slug: 'alpha', status: 'suspended' },
        { slug: 'beta', status: 'provisioning' },
        { slug: 'gamma', status: 'failed' },
      ]),
    );

    await scheduler.tick();

    // provisioning and failed are skipped: neither is guaranteed to have a
    // complete schema to run against.
    expect(seen).toEqual(['alpha']);
  });

  it('runs once with no tenant when tenancy is not on', async () => {
    const seen: string[] = [];
    const scheduler = new Scheduler(
      fakeRunner(() => { seen.push(currentTenant()?.slug ?? 'none'); return Promise.resolve(); }),
      [job('a')],
      logger(),
      new DrainState(),
      15,
      fakeRegistry([{ slug: 'alpha', status: 'active' }], false),
    );

    await scheduler.tick();

    expect(seen).toEqual(['none']);
  });

  it('does nothing, loudly, when the tenant list cannot be read', async () => {
    const seen: string[] = [];
    const broken = {
      enabled: () => Promise.reject(new Error('database is down')),
      all: () => Promise.resolve([]),
    } as unknown as TenantRegistry;

    const scheduler = new Scheduler(
      fakeRunner(() => { seen.push('ran'); return Promise.resolve(); }),
      [job('a')],
      logger(),
      new DrainState(),
      15,
      broken,
    );

    await scheduler.tick();

    // NOT a fallback to the unscoped pass: that would run every job against
    // `public`, where after adoption none of the tables exist.
    expect(seen).toEqual([]);
  });
});
