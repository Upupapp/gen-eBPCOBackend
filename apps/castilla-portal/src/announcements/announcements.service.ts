import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';

import { audit } from '../audit/audit';
import { ContentVersions } from '../http/cache';
import { inTransaction } from '../persistence/transaction';
import { SQL_CLIENT, SqlClient } from '../persistence/sql-client';

export interface DraftAnnouncement {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly category: string;
  readonly attachmentFormId?: string;
}

export type LifecycleResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The announcement lifecycle: draft, publish (or schedule), withdraw.
 *
 * NOT exposed over HTTP in this TAB, and that is deliberate. Staff
 * authentication is TAB 11, and an unauthenticated POST that publishes to a
 * municipal government's homepage is not a feature waiting for a guard — it is
 * the guard's absence with a route attached. The lifecycle is built and tested
 * here so TAB 11 supplies an identity rather than a domain.
 *
 * Every method takes an `actor`. There is no default and no 'system': the
 * database refuses a withdrawal with no event naming who did it, and this is
 * the layer that makes sure there is a name to give it.
 */
@Injectable()
export class AnnouncementsService implements OnApplicationBootstrap {
  constructor(
    @Inject(SQL_CLIENT) private readonly db: SqlClient,
    private readonly versions?: ContentVersions,
  ) {}

  /**
   * The go-live and lapse moments still ahead, registered with the cache when
   * the process starts. The tags are new anyway (a restart changes them all);
   * what would be lost is the NEXT change, the one nobody makes by hand.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (this.versions === undefined) return;
    const { rows } = await this.db.query<{
      slug: string; published_at: Date; expires_at: Date | null;
    }>(
      `select slug, published_at, expires_at from announcements
        where status = 'published' and (published_at > now() or expires_at > now())`);
    for (const row of rows) this.expireOnTime(row.slug, row.published_at, row.expires_at);
  }

  /**
   * Both of an announcement's cached answers — the list it appears in and its
   * own page. Bumping only the list left the detail tag unchanged forever, so
   * a withdrawn notice kept being served by 304 to anyone who had seen it.
   */
  private expire(slug: string): void {
    this.versions?.bump('announcements', `announcement:${slug}`);
  }

  /** The same two, again at the moments the clock changes what they say. */
  private expireOnTime(slug: string, at: Date, expiresAt: Date | null): void {
    const keys = ['announcements', `announcement:${slug}`];
    this.versions?.expireAt(at, ...keys);
    if (expiresAt !== null) this.versions?.expireAt(expiresAt, ...keys);
  }

  async draft(input: DraftAnnouncement, actor: string): Promise<LifecycleResult> {
    if (actor.trim() === '') return { ok: false, reason: 'actor-required' };
    // Refused here as well as by the schema, so an editor gets a sentence
    // rather than a constraint violation.
    if (/<[A-Za-z/!?]/.test(input.body)) return { ok: false, reason: 'body-must-be-plain-text' };

    const { rows } = await this.db.query<{ id: string }>(
      `insert into announcements (slug, title, body, category, attachment_form_id)
       values ($1,$2,$3,$4,$5)
       on conflict (slug) do nothing
       returning id`,
      [input.slug, input.title, input.body, input.category, input.attachmentFormId ?? null],
    );
    const id = rows[0]?.id;
    if (id === undefined) return { ok: false, reason: 'slug-already-used' };

    await this.record(id, 'created', actor, null);
    await audit(this.db, {
      actor, action: 'announcement-drafted', entityType: 'announcement', entityId: input.slug,
      newValue: input.title,
    });
    return { ok: true, id };
  }

  /**
   * Publish, or schedule by passing a future moment.
   *
   * One method rather than two, because they are the same act: a publication
   * time in the future is a schedule, and the read queries already compare that
   * time to the clock. Nothing has to run at the appointed minute.
   */
  async publish(slug: string, actor: string, at: Date, expiresAt?: Date): Promise<LifecycleResult> {
    if (actor.trim() === '') return { ok: false, reason: 'actor-required' };
    if (expiresAt !== undefined && expiresAt.getTime() <= at.getTime()) {
      return { ok: false, reason: 'expiry-must-follow-publication' };
    }

    const { rows } = await this.db.query<{ id: string }>(
      `update announcements
          set status = 'published', published_at = $2, expires_at = $3, updated_at = now()
        where slug = $1 and status <> 'withdrawn'
        returning id`,
      [slug, at, expiresAt ?? null],
    );
    const id = rows[0]?.id;
    // A withdrawn announcement is not re-published by the same call that
    // publishes a draft. Bringing something back is a decision of its own.
    if (id === undefined) return { ok: false, reason: 'not-found-or-withdrawn' };

    await this.record(id, 'published', actor, null);
    await audit(this.db, {
      actor, action: 'announcement-published', entityType: 'announcement', entityId: slug,
      newValue: at.toISOString(),
      detail: expiresAt === undefined ? null : `expires ${expiresAt.toISOString()}`,
    });
    // Publication is one of the three moments public content changes — and a
    // scheduled one, or one with an expiry, changes again later on its own.
    this.expire(slug);
    this.expireOnTime(slug, at, expiresAt ?? null);
    return { ok: true, id };
  }

  /**
   * Withdraw: stops being served, is never deleted.
   *
   * The event is written BEFORE the status changes, because the deferred
   * trigger checks at commit and the whole point is that a withdrawal without
   * an attributable event cannot exist — not even briefly, and not if this
   * method is interrupted between statements.
   */
  async withdraw(slug: string, actor: string, reason?: string): Promise<LifecycleResult> {
    if (actor.trim() === '') return { ok: false, reason: 'actor-required' };

    const { rows } = await this.db.query<{ id: string }>(
      "select id from announcements where slug = $1 and status <> 'withdrawn'", [slug]);
    const id = rows[0]?.id;
    if (id === undefined) return { ok: false, reason: 'not-found-or-already-withdrawn' };

    // One transaction: the withdrawal, its attributable event and its audit row.
    // A withdrawal that half-applied would leave a notice the site no longer
    // shows and no record of who took it down.
    await inTransaction(this.db, async (tx) => {
      await tx.query(
        `insert into announcement_events (announcement_id, action, actor, reason)
         values ($1,'withdrawn',$2,$3)`, [id, actor, reason ?? null]);
      await tx.query(
        "update announcements set status = 'withdrawn', updated_at = now() where id = $1", [id]);
      await audit(tx, {
        actor, action: 'announcement-withdrawn', entityType: 'announcement', entityId: slug,
        detail: reason ?? null,
      });
    });
    // And withdrawal is the third — the one where a stale cache would keep
    // showing a notice the LGU has taken down.
    this.expire(slug);
    return { ok: true, id };
  }

  /** The audit trail for one announcement, oldest first. */
  async history(slug: string): Promise<{ action: string; actor: string; reason: string | null }[]> {
    const { rows } = await this.db.query<{ action: string; actor: string; reason: string | null }>(
      `select e.action, e.actor, e.reason from announcement_events e
         join announcements a on a.id = e.announcement_id
        where a.slug = $1 order by e.at, e.action`, [slug]);
    return rows;
  }

  private async record(
    id: string, action: string, actor: string, reason: string | null,
  ): Promise<void> {
    await this.db.query(
      `insert into announcement_events (announcement_id, action, actor, reason)
       values ($1,$2,$3,$4)`,
      [id, action, actor, reason],
    );
  }
}
